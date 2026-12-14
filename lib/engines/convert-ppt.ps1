param (
    [Parameter(Mandatory=$true)]
    [string]$InputPath,
    [Parameter(Mandatory=$true)]
    [string]$OutputPath,
    [Parameter(Mandatory=$false)]
    [ValidateSet("pdf", "images")]
    [string]$Mode = "pdf"
)

$ErrorActionPreference = 'Stop'

$resolvedIn = [System.IO.Path]::GetFullPath($InputPath)
$resolvedOut = [System.IO.Path]::GetFullPath($OutputPath)

if (-not (Test-Path $resolvedIn)) {
    Write-Error "Input file not found: $resolvedIn"
    exit 1
}

# Unblock file and clear ReadOnly flag to bypass Windows Protected View restriction
Unblock-File -Path $resolvedIn -ErrorAction SilentlyContinue
try {
    [System.IO.File]::SetAttributes($resolvedIn, [System.IO.FileAttributes]::Normal)
} catch {}

if ($Mode -eq "pdf") {
    if (Test-Path $resolvedOut) {
        Remove-Item -Path $resolvedOut -Force -ErrorAction SilentlyContinue
    }
} else {
    if (-not (Test-Path $resolvedOut)) {
        New-Item -ItemType Directory -Path $resolvedOut -Force | Out-Null
    }
}

function Invoke-WithComRetry {
    param(
        [scriptblock]$Action,
        [int]$MaxAttempts = 5
    )
    for ($attempt = 1; $attempt -le $MaxAttempts; $attempt++) {
        try {
            return & $Action
        } catch {
            $msg = $_.Exception.Message
            $hresult = $_.Exception.HResult
            $isBusy = ($hresult -eq -2147418111) -or ($hresult -eq -2147417846) -or ($msg -match "RPC_E_CALL_REJECTED|busy|0x80010001|0x8001010A")
            if ($isBusy -and $attempt -lt $MaxAttempts) {
                Start-Sleep -Milliseconds (350 * $attempt)
                continue
            }
            throw
        }
    }
}

$hadPpt = @(Get-Process -Name POWERPNT -ErrorAction SilentlyContinue).Count -gt 0
$ppt = $null
$pres = $null
$prevDisplayAlerts = $null
$prevAutomationSecurity = $null

try {
    try {
        $ppt = New-Object -ComObject PowerPoint.Application
    } catch {
        Write-Host "NO_POWERPOINT_COM"
        Write-Error "Microsoft PowerPoint COM is not available on this host."
        exit 2
    }

    try { $prevDisplayAlerts = $ppt.DisplayAlerts } catch {}
    try { $prevAutomationSecurity = $ppt.AutomationSecurity } catch {}
    try { $ppt.AutomationSecurity = 3 } catch {} # msoAutomationSecurityForceDisable = 3
    try { $ppt.DisplayAlerts = 1 } catch {}       # ppAlertsNone = 1

    # 1. Open presentation without altering any slide content or layouts
    $pres = Invoke-WithComRetry {
        try {
            # Hidden background open (ReadOnly = -1, Untitled = 0, WithWindow = 0)
            return $ppt.Presentations.Open($resolvedIn, -1, 0, 0)
        } catch {
            try {
                # Windowed open fallback (needed for some Protected View / ActiveX slides)
                return $ppt.Presentations.Open($resolvedIn, -1, 0, -1)
            } catch {
                try {
                    # Protected View open & edit fallback
                    $pv = $ppt.ProtectedViewWindows.Open($resolvedIn)
                    return $pv.Edit()
                } catch {
                    # Standard Open fallback
                    return $ppt.Presentations.Open($resolvedIn)
                }
            }
        }
    }

    if (-not $pres) {
        throw "Could not open presentation in Microsoft PowerPoint."
    }

    $slideW = $pres.PageSetup.SlideWidth
    $slideH = $pres.PageSetup.SlideHeight
    $ratio = if ($slideH -gt 0) { $slideW / $slideH } else { 16.0 / 9.0 }

    if ($Mode -eq "images") {
        $exportW = [Math]::Max(1920, [Math]::Round($slideW * 2.5))
        $exportH = [Math]::Round($exportW / $ratio)
        $exportedCount = 0

        for ($i = 1; $i -le $pres.Slides.Count; $i++) {
            $slidePng = [System.IO.Path]::Combine($resolvedOut, "slide_$($i.ToString('D4')).png")
            Invoke-WithComRetry {
                $pres.Slides.Item($i).Export($slidePng, "PNG", $exportW, $exportH)
            }
            if (Test-Path $slidePng) { $exportedCount++ }
        }

        if ($exportedCount -gt 0) {
            Write-Host "SLIDE_PT_SIZE:$slideW,$slideH"
            Write-Host "IMAGES_EXPORTED:$exportedCount"
            exit 0
        } else {
            throw "PowerPoint did not export any slide images."
        }
    }

    # Configure print options strictly for full slides without frames or page scaling
    try {
        $pres.PrintOptions.OutputType = 1   # ppPrintOutputSlides = 1
        $pres.PrintOptions.FrameSlides = 0  # msoFalse
        $pres.PrintOptions.HighQuality = -1 # msoTrue
        $pres.PrintOptions.FitToPage = 0    # Never stretch/shrink slide proportions
    } catch {}

    # Method 1: Official built-in Microsoft PowerPoint PDF Export (ppSaveAsPDF = 32)
    $saveSuccess = $false
    try {
        Invoke-WithComRetry { $pres.SaveCopyAs($resolvedOut, 32) }
        if ((Test-Path $resolvedOut) -and (Get-Item $resolvedOut).Length -gt 500) {
            $saveSuccess = $true
        }
    } catch {
        try {
            Invoke-WithComRetry { $pres.SaveAs($resolvedOut, 32) }
            if ((Test-Path $resolvedOut) -and (Get-Item $resolvedOut).Length -gt 500) {
                $saveSuccess = $true
            }
        } catch {
            Write-Warning "PowerPoint SaveCopyAs/SaveAs 32 encountered an issue, trying native slide image export..."
        }
    }

    # Method 2: Native PowerPoint per-slide PNG renderer (exact 1:1 visual fidelity)
    if (-not $saveSuccess) {
        $tempBase = [System.IO.Path]::GetTempPath()
        $slideDir = [System.IO.Path]::Combine($tempBase, "ppt_slides_" + [System.Guid]::NewGuid().ToString("N"))
        New-Item -ItemType Directory -Path $slideDir -Force | Out-Null

        $exportW = [Math]::Max(1920, [Math]::Round($slideW * 2.5))
        $exportH = [Math]::Round($exportW / $ratio)

        $exportedCount = 0
        for ($i = 1; $i -le $pres.Slides.Count; $i++) {
            $slidePng = [System.IO.Path]::Combine($slideDir, "slide_$($i.ToString('D4')).png")
            try {
                Invoke-WithComRetry {
                    $pres.Slides.Item($i).Export($slidePng, "PNG", $exportW, $exportH)
                }
                if (Test-Path $slidePng) { $exportedCount++ }
            } catch {}
        }

        if ($exportedCount -gt 0) {
            Write-Host "SLIDE_PT_SIZE:$slideW,$slideH"
            Write-Host "SLIDES_DIR:$slideDir"
            exit 0
        } else {
            throw "PowerPoint was unable to export presentation slides."
        }
    }

    Write-Host "SUCCESS: $resolvedOut"
    exit 0
}
catch {
    Write-Error $_.Exception.Message
    exit 1
}
finally {
    if ($pres) {
        try { $pres.Close() } catch {}
    }
    if ($ppt) {
        if ($hadPpt) {
            if ($null -ne $prevDisplayAlerts) { try { $ppt.DisplayAlerts = $prevDisplayAlerts } catch {} }
            if ($null -ne $prevAutomationSecurity) { try { $ppt.AutomationSecurity = $prevAutomationSecurity } catch {} }
        } else {
            try {
                if ($ppt.Presentations.Count -eq 0) {
                    $ppt.Quit()
                }
            } catch {}
        }
    }
    [GC]::Collect()
    [GC]::WaitForPendingFinalizers()
}
