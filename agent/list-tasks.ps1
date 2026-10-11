# Emit a JSON array of non-Microsoft scheduled tasks to stdout.
#
# Pure ASCII source, single-line cmdlet calls on purpose -- Windows PowerShell
# 5.1 on this fleet has been seen mis-parsing multi-line .ps1 files that mix
# non-ASCII bytes with backtick line continuation (see the project's
# windows-powershell-deploy-gotchas notes). Keep it boring.
#
# [Console]::OutputEncoding must be set to UTF8 before any output -- without
# it, task names containing non-ASCII characters (Chinese task names exist on
# this fleet) get mangled when this script's stdout is captured by a parent
# process instead of a real console.
#
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File list-tasks.ps1

[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

# Known gap (confirmed 2026-09-20 on AILAB, not a bug in this script): a
# non-elevated caller's Get-ScheduledTask enumeration silently omits tasks
# registered with RunLevel=Highest or a SYSTEM/ServiceAccount principal --
# this is Windows' own split-token enumeration restriction, not something
# fixable here. This agent's scheduled task (ConsoleAgent) deliberately runs
# at RunLevel=Limited, so any task registered as RunLevel=Highest or as
# SYSTEM is invisible to this script no matter what it does -- an elevated
# admin session (interactive logon, SSH) sees the full list because it holds
# the unfiltered token. Seeing those tasks here would require running the
# agent itself at a higher privilege level, which is a real security
# tradeoff and not something to change as a side effect of a read-only
# display feature.
$tasks = Get-ScheduledTask | Where-Object { $_.TaskPath -notlike '\Microsoft*' }

$results = @()
foreach ($task in $tasks) {
    try {
        $info = $task | Get-ScheduledTaskInfo -ErrorAction Stop
    } catch {
        # Silently dropping a task here used to mean zero trace anywhere --
        # a transient Task Scheduler COM failure for one task (seen in
        # practice when something else queries the COM API at the same
        # moment) would just make it vanish from the UI with nothing in any
        # log to explain why. Write to stderr instead: it does not touch
        # stdout's JSON, and the agent-side caller logs stderr on both
        # success and failure paths.
        [Console]::Error.WriteLine("Get-ScheduledTaskInfo failed for '" + $task.TaskName + "': " + $_.Exception.Message)
        continue
    }
    $lastRun = $null
    if ($info.LastRunTime) { $lastRun = $info.LastRunTime.ToString("o") }
    $nextRun = $null
    if ($info.NextRunTime) { $nextRun = $info.NextRunTime.ToString("o") }
    $results += [PSCustomObject]@{
        Name = $task.TaskName
        Path = $task.TaskPath
        State = $task.State.ToString()
        LastRunTime = $lastRun
        LastTaskResult = $info.LastTaskResult
        NextRunTime = $nextRun
    }
}

# ConvertTo-Json collapses a 0- or 1-element array into a bare object/empty
# string instead of a JSON array -- force the shape so the agent-side parser
# always gets a list, regardless of how many tasks exist right now.
if ($results.Count -eq 0) {
    Write-Output "[]"
} elseif ($results.Count -eq 1) {
    Write-Output ("[" + ($results | ConvertTo-Json -Depth 4) + "]")
} else {
    Write-Output ($results | ConvertTo-Json -Depth 4)
}
