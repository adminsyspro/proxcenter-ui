// The "sign out of Windows" action of the VDI portal (roadmap#285): one fixed
// PowerShell command run by the QEMU guest agent, as SYSTEM, in the desktop.
// The command is a constant: nothing from a request, a user or the database is
// ever put into it.
import { agentExec, type AgentTarget } from '@/lib/guestFileRestore/writers/agent'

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
