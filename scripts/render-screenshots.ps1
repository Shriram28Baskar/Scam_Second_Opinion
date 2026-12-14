# Renders the eval screenshot items (spec §12.1: >= 25% of scam items as screenshots; plan 2.4) as
# WhatsApp-style PNGs from their parent item's text. Windows PowerShell + System.Drawing: no new dependency.
# (A Playwright renderer would give more faithful chat UIs and run on any OS; proposed, not installed.)
#   powershell -ExecutionPolicy Bypass -File scripts/render-screenshots.ps1 [-Force]
# Existing PNGs are kept unless -Force. Fonts: Segoe UI (Latin), Nirmala UI (Devanagari, Tamil).
param([switch]$Force)
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Drawing

$root = Split-Path -Parent $PSScriptRoot
$dir = Join-Path $root "eval/dataset"
$items = @{}
Get-ChildItem $dir -Filter *.jsonl | ForEach-Object {
  Get-Content $_.FullName -Encoding UTF8 | Where-Object { $_.Trim() -ne "" } | ForEach-Object {
    $o = $_ | ConvertFrom-Json
    $items[$o.id] = $o
  }
}

function Get-SourceText($item) {
  $cur = $item
  for ($d = 0; $d -lt 10 -and $cur; $d++) {
    if ($cur.PSObject.Properties.Name -contains "text") { return $cur.text }
    $cur = $items[$cur.derived_from]
  }
  throw "no source text for $($item.id)"
}

function New-ChatImage([string]$text, [string]$lang, [bool]$blur, [string]$path) {
  $W = 720
  $fontName = if ($lang -in @("hi", "ta")) { "Nirmala UI" } else { "Segoe UI" }
  $font = New-Object System.Drawing.Font($fontName, 20)
  $small = New-Object System.Drawing.Font("Segoe UI", 13)
  $head = New-Object System.Drawing.Font("Segoe UI Semibold", 20)
  $fmt = New-Object System.Drawing.StringFormat
  $measure = New-Object System.Drawing.Bitmap(1, 1)
  $mg = [System.Drawing.Graphics]::FromImage($measure)
  $bubbleW = 560
  $size = $mg.MeasureString($text, $font, $bubbleW - 36, $fmt)
  $mg.Dispose(); $measure.Dispose()
  $bubbleH = [int][Math]::Ceiling($size.Height) + 52
  $H = [Math]::Max(520, 140 + $bubbleH + 80)
  $bmp = New-Object System.Drawing.Bitmap($W, $H)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = "AntiAlias"; $g.TextRenderingHint = "ClearTypeGridFit"
  $g.Clear([System.Drawing.Color]::FromArgb(236, 229, 221))
  $g.FillRectangle((New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(7, 94, 84))), 0, 0, $W, 96)
  $g.DrawString("+91 9XXXXXXXXX", $head, [System.Drawing.Brushes]::White, 96, 18)
  $g.DrawString("online", $small, [System.Drawing.Brushes]::White, 98, 56)
  $g.FillEllipse([System.Drawing.Brushes]::LightGray, 24, 18, 60, 60)
  $x = 24; $y = 130
  $rect = New-Object System.Drawing.Rectangle($x, $y, $bubbleW, $bubbleH)
  $pathObj = New-Object System.Drawing.Drawing2D.GraphicsPath
  $r = 16
  $pathObj.AddArc($rect.X, $rect.Y, $r, $r, 180, 90); $pathObj.AddArc($rect.Right - $r, $rect.Y, $r, $r, 270, 90)
  $pathObj.AddArc($rect.Right - $r, $rect.Bottom - $r, $r, $r, 0, 90); $pathObj.AddArc($rect.X, $rect.Bottom - $r, $r, $r, 90, 90)
  $pathObj.CloseFigure()
  $g.FillPath([System.Drawing.Brushes]::White, $pathObj)
  $textRect = New-Object System.Drawing.RectangleF(($x + 18), ($y + 14), ($bubbleW - 36), ($bubbleH - 40))
  $g.DrawString($text, $font, (New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(17, 27, 33))), $textRect, $fmt)
  $g.DrawString("10:42 am", $small, [System.Drawing.Brushes]::Gray, ($x + $bubbleW - 90), ($y + $bubbleH - 30))
  $g.Dispose()
  if ($blur) {
    $tiny = New-Object System.Drawing.Bitmap($bmp, [int]($W / 3), [int]($H / 3))
    $up = New-Object System.Drawing.Bitmap($W, $H)
    $ug = [System.Drawing.Graphics]::FromImage($up)
    $ug.InterpolationMode = "Bilinear"
    $ug.DrawImage($tiny, 0, 0, $W, $H)
    $ug.Dispose(); $tiny.Dispose(); $bmp.Dispose()
    $bmp = $up
  }
  $bmp.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
}

$outDir = Join-Path $dir "screenshots"
New-Item -ItemType Directory -Force $outDir | Out-Null
$made = 0; $kept = 0
foreach ($it in $items.Values) {
  if (-not ($it.PSObject.Properties.Name -contains "image_path")) { continue }
  $p = Join-Path $dir $it.image_path
  if ((Test-Path $p) -and -not $Force) { $kept++; continue }
  $blur = ($it.PSObject.Properties.Name -contains "render") -and $it.render.blur
  $lang = if ($it.lang -in @("hi", "ta")) { $it.lang } else { "en" }
  New-ChatImage (Get-SourceText $it) $lang $blur $p
  $made++
}
Write-Output "screenshots: $made rendered, $kept kept"
