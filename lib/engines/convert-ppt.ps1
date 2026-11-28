param (
    [Parameter(Mandatory=$true)]
    [string]$InputPath,
    [Parameter(Mandatory=$true)]
    [string]$OutputPath
)

$ErrorActionPreference = 'Stop'

$resolvedIn = [System.IO.Path]::GetFullPath($InputPath)
$resolvedOut = [System.IO.Path]::GetFullPath($OutputPath)

if (-not (Test-Path $resolvedIn)) {
    Write-Error "Input file not found: $resolvedIn"
    exit 1
}

# Unblock file and clear ReadOnly flag to bypass Windows Protected View restriction on downloaded presentations
Unblock-File -Path $resolvedIn -ErrorAction SilentlyContinue
try {
    [System.IO.File]::SetAttributes($resolvedIn, [System.IO.FileAttributes]::Normal)
} catch {}

# Clear target output file if it exists to avoid overwrite dialogs
if (Test-Path $resolvedOut) {
    Remove-Item -Path $resolvedOut -Force -ErrorAction SilentlyContinue
}

$hadPpt = @(Get-Process -Name POWERPNT -ErrorAction SilentlyContinue).Count -gt 0
$ppt = $null
$pres = $null

try {
    $ppt = New-Object -ComObject PowerPoint.Application
    # Suppress all security prompts and modal dialogs
    try { $ppt.AutomationSecurity = 3 } catch {} # msoAutomationSecurityForceDisable = 3
    try { $ppt.DisplayAlerts = 1 } catch {}       # ppAlertsNone = 1
    
    # 1. Attempt opening in hidden background mode (ReadOnly = -1, Untitled = 0, WithWindow = 0)
    try {
        $pres = $ppt.Presentations.Open($resolvedIn, -1, 0, 0)
    }
    catch {
        # 2. If background mode fails on complex slides, open with window context
        try {
            $pres = $ppt.Presentations.Open($resolvedIn, -1, 0, -1)
        }
        catch {
            # 3. If file opens in Protected View mode, unprotect and get editable presentation
            try {
                $pv = $ppt.ProtectedViewWindows.Open($resolvedIn)
                $pres = $pv.Edit()
            }
            catch {
                # 4. Standard Open fallback
                $pres = $ppt.Presentations.Open($resolvedIn)
            }
        }
    }
    
    if (-not $pres) {
        throw "Could not open presentation in Microsoft PowerPoint."
    }
    
    # Configure print options to export 100% EXACT full slides (not handouts, not notes, not outlines)
    try {
        $pres.PrintOptions.OutputType = 1 # ppPrintOutputSlides = 1
        $pres.PrintOptions.FrameSlides = 0 # msoFalse
        $pres.PrintOptions.HighQuality = -1 # msoTrue
        $pres.PrintOptions.FitToPage = -1 # msoTrue
    } catch {}

    # Method 1: Official built-in Microsoft PowerPoint PDF Export (ppSaveAsPDF = 32)
    # Generates exact 1:1 pixel-perfect slides matching PowerPoint exactly
    $saveSuccess = $false
    try {
        $pres.SaveCopyAs($resolvedOut, 32)
        if ((Test-Path $resolvedOut) -and (Get-Item $resolvedOut).Length -gt 1000) {
            $saveSuccess = $true
        }
    } catch {
        try {
            $pres.SaveAs($resolvedOut, 32)
            if ((Test-Path $resolvedOut) -and (Get-Item $resolvedOut).Length -gt 1000) {
                $saveSuccess = $true
            }
        } catch {
            Write-Warning "PowerPoint SaveCopyAs/SaveAs 32 encountered an issue, trying slide image export..."
        }
    }
    
    # Method 2: If SaveAs did not generate the complete PDF, export exact slide images using PowerPoint's own renderer
    if (-not $saveSuccess) {
        $tempBase = [System.IO.Path]::GetTempPath()
        $slideDir = [System.IO.Path]::Combine($tempBase, "ppt_slides_" + [System.Guid]::NewGuid().ToString("N"))
        New-Item -ItemType Directory -Path $slideDir -Force | Out-Null
        
        $slideW = $pres.PageSetup.SlideWidth
        $slideH = $pres.PageSetup.SlideHeight
        $ratio = if ($slideH -gt 0) { $slideW / $slideH } else { 16/9 }
        # 1920x1080 or 2560x1440 native PowerPoint hardware-accelerated rasterization
        $exportW = [Math]::Max(1920, [Math]::Round($slideW * 2.5))
        $exportH = [Math]::Round($exportW / $ratio)
        
        $exportedCount = 0
        for ($i = 1; $i -le $pres.Slides.Count; $i++) {
            $slidePng = [System.IO.Path]::Combine($slideDir, "slide_$($i.ToString('D4')).png")
            try {
                $pres.Slides.Item($i).Export($slidePng, "PNG", $exportW, $exportH)
                if (Test-Path $slidePng) { $exportedCount++ }
            } catch {}
        }
        
        if ($exportedCount -gt 0) {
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
    if ($ppt -and -not $hadPpt) {
        try {
            if ($ppt.Presentations.Count -eq 0) {
                $ppt.Quit()
            }
        } catch {}
    }
    [GC]::Collect()
    [GC]::WaitForPendingFinalizers()
}
