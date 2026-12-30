$ErrorActionPreference = 'Stop'

function Find-StudyMateNode {
    if ($env:STUDYMATE_NODE) {
        if ($env:STUDYMATE_NODE -notmatch '^[A-Za-z]:[\\/]' -or
            !(Test-Path -LiteralPath $env:STUDYMATE_NODE -PathType Leaf)) {
            throw 'Set STUDYMATE_NODE to the absolute path of a Node.js 24+ executable.'
        }
        return $env:STUDYMATE_NODE
    }
    $paths = @(Get-Command node.exe -All -CommandType Application -ErrorAction SilentlyContinue)
    foreach ($item in $paths) {
        if ((Get-Item -LiteralPath $item.Source).VersionInfo.ProductMajorPart -ge 24) {
            return $item.Source
        }
    }
    # Explorer may not inherit the Node runtime available inside a Codex terminal.
    if (Get-Command Get-AppxPackage -ErrorAction SilentlyContinue) {
        $packages = Get-AppxPackage -Name 'OpenAI.CodexPrimaryRuntime*' -ErrorAction SilentlyContinue |
            Where-Object { $_.PublisherId -eq '3k8sg7r9htsxt' } |
            Sort-Object Version -Descending
        foreach ($package in $packages) {
            $candidate = Join-Path $package.InstallLocation 'dependencies\node\bin\node.exe'
            if ((Test-Path -LiteralPath $candidate -PathType Leaf) -and
                (Get-Item -LiteralPath $candidate).VersionInfo.ProductMajorPart -ge 24) {
                return $candidate
            }
        }
    }
    # A shim may omit version metadata. cli.mjs checks the actual runtime.
    if ($paths.Count) { return $paths[0].Source }
    throw 'StudyMate requires Node.js 24+. Install Node.js or set STUDYMATE_NODE.'
}

$node24 = Find-StudyMateNode
$entry = Join-Path $PSScriptRoot 'start.mjs'
if ($MyInvocation.ExpectingInput) {
    $OutputEncoding = [System.Text.UTF8Encoding]::new($false)
    $input | & $node24 $entry @args
} else {
    & $node24 $entry @args
}
if ($LASTEXITCODE -ne 0) { throw "StudyMate failed ($LASTEXITCODE)" }
