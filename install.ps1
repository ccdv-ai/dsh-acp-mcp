$ErrorActionPreference = "Stop"

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$Node = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $Node) {
    throw "Node.js >=18 is required to install dsh-acp-mcp."
}
$NodeMajor = [int]((& $Node.Source -p "process.versions.node.split('.')[0]").Trim())
if ($NodeMajor -lt 18) {
    throw "Node.js >=18 is required to install dsh-acp-mcp (found v$NodeMajor)."
}

$InstallerArgs = @()
if (-not $env:MCP_SERVER_JS -and ($args -notcontains "--server")) {
    $InstallerArgs += @("--server", (Join-Path $ScriptDir "server.mjs"))
}
$InstallerArgs += $args

& $Node.Source (Join-Path $ScriptDir "scripts\update-mcp-config.mjs") @InstallerArgs
if ($LASTEXITCODE -ne 0) {
    exit $LASTEXITCODE
}
