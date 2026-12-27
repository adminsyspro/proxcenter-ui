import { shellEscape } from "@/lib/ssh/exec"

/**
 * Decode an NFC disk export while it downloads (discussion 1657).
 *
 * vCenter sends each disk as a stream-optimized VMDK. Read as a file, that
 * format finds its grains through tables of 32-bit sector numbers, so nothing
 * stored past 2 TiB of compressed data can be found: QEMU reads elsewhere in
 * the file and fails, or returns wrong data. Read as a stream it has no such
 * limit, because the marker in front of each grain carries its disk address on
 * 64 bits. The script below reads the stream once, in order, and writes the
 * grains where they belong in a sparse raw file.
 */

/**
 * Capacity from which a disk may exceed 2 TiB on the wire. A little under it:
 * data that does not compress grows by almost 1 % with the markers and padding.
 */
const DECODE_MIN_CAPACITY = 1.9 * 1024 ** 4

/**
 * Whether the disks of a VM are decoded while they download. Decided for the
 * VM and not per disk: the lease does not list the disks in the order of the
 * VM's configuration, so a capacity cannot be tied to a download beforehand.
 * An unknown capacity (0) decodes, which is right for a disk of any size.
 */
export function needsStreamDecode(capacities: number[]): boolean {
  return capacities.some(c => !(c > 0) || c >= DECODE_MIN_CAPACITY)
}

/** Extension of a decoded disk: raw for diskFormatOf, and never mistaken for a converted image to import. */
export const DECODED_DISK_EXTENSION = "nfcraw"

export const NFC_DECODE_SCRIPT_NAME = "nfc-decode.pl"

/** Prints `ok` when the node's perl has the zlib module the script needs (part of Debian's perl). */
export const DECODER_CHECK_COMMAND = `perl -MCompress::Raw::Zlib -e 'print "ok"' 2>&1`

/**
 * `perl decode.pl <output> <status file>` reads the stream on stdin.
 *
 * The status file holds one line in the format of the stream probe
 * (./nfc-stream-probe), refreshed every other second and at the end; `size`
 * and `pos` are both the bytes received.
 *
 * Exit codes: 2 the stream stopped early, 3 it is not one we can trust, 4 the
 * disk could not be written. Nothing but 0 leaves a usable file.
 */
export const NFC_STREAM_DECODE_SCRIPT = String.raw`use strict;
use warnings;
use Compress::Raw::Zlib;
my ($file, $status) = @ARGV;
my ($wire, $position, $capacity, $eos, $reported) = (0, 0, 0, 0, 0);
sub fail { my ($code, $msg) = @_; print STDERR "$msg\n"; exit $code; }
sub report {
  open(my $s, '>', "$status.tmp") or return;
  printf {$s} "size=%d pos=%d position=%d capacity=%d eos=%d\n", $wire, $wire, $position, $capacity, $eos;
  close($s) and rename("$status.tmp", $status);
  $reported = time();
}
sub take {
  my ($n) = @_;
  my $b = '';
  while (length($b) < $n) {
    my $r = sysread(STDIN, $b, $n - length($b), length($b));
    last unless $r;
    $wire += $r;
  }
  return $b;
}
sub need {
  my ($n) = @_;
  my $b = take($n);
  fail(2, "the stream ended before its end-of-stream marker, after $wire bytes") if length($b) < $n;
  return $b;
}
sub skip {
  my ($left) = @_;
  while ($left > 0) {
    my $c = $left > 1048576 ? 1048576 : $left;
    need($c);
    $left -= $c;
  }
}
binmode(STDIN);
my $hdr = take(512);
fail(3, "not a VMDK stream") if length($hdr) >= 4 && substr($hdr, 0, 4) ne 'KDMV';
fail(2, "the stream ended before its end-of-stream marker, inside its header") if length($hdr) < 512;
my $flags = unpack('L<', substr($hdr, 8, 4));
my ($cap, $gs) = unpack('Q< Q<', substr($hdr, 12, 16));
my $overhead = unpack('Q<', substr($hdr, 64, 8));
my $algorithm = unpack('S<', substr($hdr, 77, 2));
fail(3, "not a compressed VMDK stream (flags $flags, algorithm $algorithm)") unless ($flags & 0x30000) == 0x30000 && $algorithm == 1;
fail(3, "implausible VMDK header (capacity $cap, grain $gs, overhead $overhead)")
  if $cap == 0 || $cap > 2**50 || $gs == 0 || $gs > 65536 || $overhead == 0 || $overhead > 2**32;
$capacity = $cap * 512;
my $grain = $gs * 512;
open(my $out, '>:raw', $file) or fail(4, "cannot create $file: $!");
truncate($out, $capacity) or fail(4, "cannot size $file to $capacity bytes: $!");
report();
skip(($overhead - 1) * 512);
while (1) {
  my $m = need(512);
  my ($val, $len, $type) = unpack('Q< L< L<', $m);
  if ($len == 0) {
    last if $type == 0;
    skip($val * 512);
    next;
  }
  my $at = "grain at sector $val";
  fail(3, "$at is outside the disk") if $val >= $cap;
  fail(3, "$at has an implausible length ($len)") if $len > 2 * $grain + 1024;
  my $total = int(($len + 12 + 511) / 512) * 512;
  $m .= need($total - 512) if $total > 512;
  my $packed = substr($m, 12, $len);
  my ($z) = Compress::Raw::Zlib::Inflate->new(-Bufsize => $grain);
  my $data = '';
  my $st = $z->inflate($packed, $data);
  fail(3, "$at is corrupt") unless $st == Z_STREAM_END && length($data) == $grain;
  my $offset = $val * 512;
  my $end = $offset + $grain;
  if ($end > $capacity) {
    $end = $capacity;
    substr($data, $end - $offset) = '';
  }
  if ($data =~ /[^\0]/) {
    sysseek($out, $offset, 0) or fail(4, "cannot write $file: $!");
    my $done = 0;
    while ($done < length($data)) {
      my $w = syswrite($out, $data, length($data) - $done, $done);
      fail(4, "cannot write $file: $!") unless $w;
      $done += $w;
    }
  }
  $position = $end if $end > $position;
  report() if time() - $reported >= 2;
}
$eos = 1;
1 while length(take(65536));
report();
close($out) or fail(4, "cannot write $file: $!");
`

/** Where curl must write for decodeDownloadCommand to read it: its stdout carries the write-out figures. */
export const DECODE_CURL_OUTPUT = "/dev/fd/3"

/** Added to the decoder's exit code in the exit file, past every curl code. */
export const DECODE_EXIT_BASE = 1000

/**
 * Shell commands (bash) that stream curl into the decoder and write one exit
 * code. A decoder that stops breaks curl's pipe, so curl's "write error" (23,
 * or a SIGPIPE) then hides the cause and the decoder's code is the one kept;
 * any other curl failure is the cause of a stream the decoder found cut.
 */
export function decodeDownloadCommand(f: {
  curlCfg: string; statsFile: string; errFile: string; exitFile: string
  script: string; localPath: string; statusFile: string
}): string {
  const q = shellEscape

  return `: > ${q(f.errFile)}; ` +
    `curl -K ${q(f.curlCfg)} 3>&1 >${q(f.statsFile)} 2>>${q(f.errFile)} | ` +
    `perl ${q(f.script)} ${q(f.localPath)} ${q(f.statusFile)} 2>>${q(f.errFile)}; ` +
    `ps=("\${PIPESTATUS[@]}"); c=\${ps[0]}; d=\${ps[1]}; ` +
    `if [ "$d" -ne 0 ] && { [ "$c" -eq 0 ] || [ "$c" -eq 23 ] || [ "$c" -ge 128 ]; }; then c=$((${DECODE_EXIT_BASE} + d)); fi; ` +
    `echo "$c" > ${q(f.exitFile)}; ` +
    `rm -f ${q(f.curlCfg)}`
}

/** What went wrong in the decoder, null for an exit code of curl's. */
export function decodeFailureMessage(exitCode: number, stderr: string): string | null {
  if (exitCode < DECODE_EXIT_BASE) return null
  const detail = stderr.trim() || "(no message)"
  switch (exitCode - DECODE_EXIT_BASE) {
    case 2: return `The disk stream from vCenter is incomplete: ${detail}. Retry the migration.`
    case 3: return `The disk stream from vCenter could not be decoded: ${detail}`
    case 4: return `The disk could not be written to the temporary storage of the node: ${detail}`
    default: return `The decoder of the disk stream failed on the node: ${detail}`
  }
}
