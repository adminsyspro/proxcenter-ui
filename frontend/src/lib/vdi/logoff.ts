// The sign-out action of the VDI portal (roadmap#285): one fixed command run by
// the QEMU guest agent in the desktop, PowerShell as SYSTEM on Windows, Python as
// root on Linux. The command is a constant: nothing from a request, a user or the
// database is ever put into it.
import { sleep } from '@/lib/guestFileRestore/stream'
import { agentExec, type AgentTarget } from '@/lib/guestFileRestore/writers/agent'

import { codeOnly, run } from './guestAgent'
import { LINUX_LOGOFF_COMMAND } from './linuxScripts'
import { logVdiFailure } from './log'

/**
 * Lists the Terminal Services sessions (WTS API), skips session 0 and the
 * sessions without a user name, logs off the others and prints how many.
 * Locale independent; `shutdown /l` would sign out SYSTEM itself.
 */
export const LOGOFF_SCRIPT = String.raw`$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class PxcWts {
  [StructLayout(LayoutKind.Sequential)] struct Info { public int Id; public IntPtr Station; public int State; }
  [DllImport("wtsapi32.dll", SetLastError = true)] static extern bool WTSEnumerateSessionsW(IntPtr server, int reserved, int version, out IntPtr info, out int count);
  [DllImport("wtsapi32.dll", SetLastError = true)] static extern bool WTSQuerySessionInformationW(IntPtr server, int id, int infoClass, out IntPtr buffer, out int bytes);
  [DllImport("wtsapi32.dll", SetLastError = true)] static extern bool WTSLogoffSession(IntPtr server, int id, bool wait);
  [DllImport("wtsapi32.dll")] static extern void WTSFreeMemory(IntPtr memory);
  const int WTSUserName = 5;
  public static int LogoffUsers() {
    IntPtr list; int count;
    if (!WTSEnumerateSessionsW(IntPtr.Zero, 0, 1, out list, out count)) throw new System.ComponentModel.Win32Exception();
    int done = 0;
    try {
      int size = Marshal.SizeOf(typeof(Info));
      for (int i = 0; i < count; i++) {
        Info s = (Info)Marshal.PtrToStructure(new IntPtr(list.ToInt64() + i * size), typeof(Info));
        if (s.Id == 0) continue;
        IntPtr name; int bytes;
        if (!WTSQuerySessionInformationW(IntPtr.Zero, s.Id, WTSUserName, out name, out bytes)) continue;
        string user = Marshal.PtrToStringUni(name);
        WTSFreeMemory(name);
        if (String.IsNullOrEmpty(user)) continue;
        if (!WTSLogoffSession(IntPtr.Zero, s.Id, false)) throw new System.ComponentModel.Win32Exception();
        done++;
      }
    } finally { WTSFreeMemory(list); }
    return done;
  }
}
'@
[PxcWts]::LogoffUsers()
`.trimEnd()

export const LOGOFF_COMMAND: readonly string[] = Object.freeze([
  'powershell.exe', '-NoProfile', '-NonInteractive', '-EncodedCommand',
  Buffer.from(LOGOFF_SCRIPT, 'utf16le').toString('base64'),
])

export const LOGOFF_TIMEOUT_MS = 30_000

/** The guest agent is not running or does not answer. */
export class LogoffAgentUnavailable extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LogoffAgentUnavailable'
  }
}

/** What agent.ts reports when there is no agent to talk to (not running, not installed, no answer). */
const NO_AGENT_RE = /guest agent is not running|not running|no qemu guest agent|timed out|timeout|econn|ehostunreach|enotfound/i

/** Signs every user session out of the Windows guest; resolves to how many were. */
export async function logoffWindowsSessions(target: AgentTarget, signal: AbortSignal = new AbortController().signal): Promise<number> {
  let r
  try {
    r = await agentExec(target, [...LOGOFF_COMMAND], undefined, signal, LOGOFF_TIMEOUT_MS)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    if (NO_AGENT_RE.test(msg)) throw new LogoffAgentUnavailable(msg)
    throw e
  }
  if (r.exitcode !== 0) throw new Error(`logoff script exited ${r.exitcode}: ${r.err.slice(0, 500)}`)
  const n = Number.parseInt(r.out.trim(), 10)
  if (!Number.isFinite(n) || n < 0) throw new Error(`logoff script printed an unexpected output: ${r.out.slice(0, 100)}`)
  return n
}

const BUSY_PAUSE_MS = 1_000

/**
 * Runs a script that signs people out of a desktop; resolves to what it says. An
 * opening under way in the desktop is waited for, and a command that did not end in
 * time run again, as long as `signal` allows.
 */
export async function closeSession(target: AgentTarget, command: Parameters<typeof run>[1], signal: AbortSignal): Promise<Record<string, unknown>> {
  for (;;) {
    const r = await run(target, command, signal, LOGOFF_TIMEOUT_MS).catch((e: unknown) => {
      const msg = e instanceof Error ? e.message : String(e)
      throw NO_AGENT_RE.test(msg) ? new LogoffAgentUnavailable(msg) : e
    })
    if (r.kind === 'silent') throw new LogoffAgentUnavailable('the guest agent does not answer')
    if (r.kind === 'refused') throw new Error('the guest agent refused the logoff script')
    if (r.kind === 'answer') {
      if (r.value.programs === false) logVdiFailure(`logoff of the Linux desktop with VMID ${target.vmid}`, 'its session is closed, but what its user left there may still run')
      return r.value
    }
    if (!/^lock: busy |: TimeoutExpired /.test(r.detail)) throw new Error(`logoff script failed: ${codeOnly(r.detail)}`)
    await sleep(BUSY_PAUSE_MS, signal).catch(() => {})
    if (signal.aborted) throw new LogoffAgentUnavailable('the desktop was still at work')
  }
}

/** Closes the session of a Linux desktop, and what its user left running; resolves to 1 when it was open, else 0. */
export async function logoffLinuxSession(target: AgentTarget, signal: AbortSignal): Promise<number> {
  const { closed } = await closeSession(target, LINUX_LOGOFF_COMMAND, signal)
  if (closed !== 0 && closed !== 1) throw new Error('logoff script printed an unexpected output')
  return closed
}
