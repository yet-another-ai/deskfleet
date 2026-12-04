# Start the generated helper from a console-free process with redirected streams.
# The stand-in host stays alive until inspected, so even headless CI can catch
# the launcher's automatic console allocation without polling for a short flash.
param([string]$Helper, [string]$Node)
$ErrorActionPreference = 'Stop'
Add-Type -Name Console -Namespace Probe -MemberDefinition @'
[DllImport("kernel32.dll")] public static extern bool FreeConsole();
[DllImport("kernel32.dll", SetLastError=true)] private static extern bool AttachConsole(uint pid);
[DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();
[DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
public static bool TryAttach(uint pid) {
    if (AttachConsole(pid)) return true;
    int error = Marshal.GetLastWin32Error();
    if (error == 6) return false; // ERROR_INVALID_HANDLE: this process has no console.
    throw new System.ComponentModel.Win32Exception(error);
}
'@
[void][Probe.Console]::FreeConsole()
if ([Probe.Console]::GetConsoleWindow() -ne [IntPtr]::Zero) { throw 'Probe has a console' }

$start = [Diagnostics.ProcessStartInfo]::new($Helper)
$start.UseShellExecute = $false
$start.CreateNoWindow = $false
$start.RedirectStandardInput = $start.RedirectStandardOutput = $start.RedirectStandardError = $true
$start.Environment['DESKFLEET_ASKPASS_HOST'] = $Node
$start.Environment['DESKFLEET_ASKPASS_ELECTRON'] = ''
$start.Environment['DESKFLEET_ASKPASS_HOST_ARG_COUNT'] = '3'
$start.Environment['DESKFLEET_ASKPASS_HOST_ARG_0'] = '-e'
$start.Environment['DESKFLEET_ASKPASS_HOST_ARG_1'] = @'
console.log(process.pid)
process.stdin.once("data", () => { console.log("answer"); console.error("diagnostic"); process.stdin.destroy() })
'@
$start.Environment['DESKFLEET_ASKPASS_HOST_ARG_2'] = '--'

$p = [Diagnostics.Process]::Start($start)
try {
    $ready = $p.StandardOutput.ReadLineAsync()
    if (!$ready.Wait(10000) -or !$ready.Result) { throw 'Askpass host did not report its PID' }
    $launcherConsole = [Probe.Console]::TryAttach($p.Id)
    if ($launcherConsole) { [void][Probe.Console]::FreeConsole() }

    $hostWindow = $false
    if ([Probe.Console]::TryAttach([uint32]$ready.Result)) {
        $hostWindow = [Probe.Console]::IsWindowVisible([Probe.Console]::GetConsoleWindow())
        [void][Probe.Console]::FreeConsole()
    }

    $p.StandardInput.WriteLine('finish')
    if (!$p.WaitForExit(10000)) { throw 'Askpass did not exit' }
    [ordered]@{
        launcherConsole = $launcherConsole
        hostWindow = $hostWindow
        stdout = $p.StandardOutput.ReadToEnd().TrimEnd()
        stderr = $p.StandardError.ReadToEnd().TrimEnd()
        exit = $p.ExitCode
    } | ConvertTo-Json -Compress
} finally {
    if (!$p.HasExited) { $p.Kill($true) }
    $p.Dispose()
}
