// Reads the active (foreground) window on Windows by running one small PowerShell process.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const PS_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class MgFg {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
}
"@
$names = @{}
while ($true) {
  $h = [MgFg]::GetForegroundWindow()
  $sb = New-Object System.Text.StringBuilder 1024
  [void][MgFg]::GetWindowText($h, $sb, 1024)
  [uint32]$procId = 0
  [void][MgFg]::GetWindowThreadProcessId($h, [ref]$procId)
  $app = ''
  if ($procId -gt 0) {
    $p = Get-Process -Id $procId
    if ($p) {
      $app = $p.ProcessName
      if ($names.ContainsKey($app)) { $app = $names[$app] }
      else {
        $nice = $null
        try { $nice = $p.MainModule.FileVersionInfo.FileDescription } catch {}
        if ($nice -and $nice.Trim().Length -gt 0) { $names[$p.ProcessName] = $nice.Trim(); $app = $nice.Trim() }
        else { $names[$p.ProcessName] = $p.ProcessName }
      }
    }
  }
  $line = (@{ app = $app; title = $sb.ToString() } | ConvertTo-Json -Compress)
  [Console]::Out.WriteLine($line)
  Start-Sleep -Seconds 3
}
`;

class WindowWatcher {
  constructor(workDir) {
    this.workDir = workDir;
    this.current = { app: '', title: '' };
    this.proc = null;
    this.stopped = true;
    this.restarts = 0;
    this.lastError = '';
  }

  start() {
    this.stopped = false;
    if (process.platform !== 'win32') { this.current = { app: 'Unknown', title: '' }; return; }
    this._spawn();
  }

  _spawn() {
    if (this.stopped || this.proc) return;
    try {
      const file = path.join(this.workDir, 'active-window.ps1');
      fs.writeFileSync(file, '\ufeff' + PS_SCRIPT, 'utf8');
      const proc = spawn('powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      this.proc = proc;
      let buf = '';
      proc.stdout.setEncoding('utf8');
      proc.stdout.on('data', (chunk) => {
        buf += chunk;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (!line.startsWith('{')) continue;
          try {
            const o = JSON.parse(line);
            this.current = { app: String(o.app || ''), title: String(o.title || '') };
            this.restarts = 0;
          } catch (_) {}
        }
      });
      proc.stderr.setEncoding('utf8');
      proc.stderr.on('data', (d) => { this.lastError = String(d).slice(0, 300); });
      const done = () => {
        if (this.proc !== proc) return;
        this.proc = null;
        if (!this.stopped && this.restarts < 20) {
          this.restarts += 1;
          setTimeout(() => this._spawn(), 5000);
        }
      };
      proc.on('exit', done);
      proc.on('error', (e) => { this.lastError = e.message; done(); });
    } catch (e) {
      this.lastError = e.message;
    }
  }

  stop() {
    this.stopped = true;
    if (this.proc) { try { this.proc.kill(); } catch (_) {} this.proc = null; }
  }
}

module.exports = { WindowWatcher };
