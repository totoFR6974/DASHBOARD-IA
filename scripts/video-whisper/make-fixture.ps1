# Génère une vidéo de test SANS sous-titres : voix française de synthèse (Windows SAPI) lisant un texte connu, sur fond noir.
# Sert au test de bout en bout de la transcription locale (Whisper) : `npm run smoke:videowhisper` (voir docs/RECETTE-WHISPER.md).
#   -Text    fichier texte à lire (UTF-8)
#   -Out     vidéo MP4 à produire (le dossier est créé)
#   -Ffmpeg  chemin de ffmpeg.exe
#   -Paragraphs  nombre de paragraphes à lire (0 = tout le texte)
#   -Voice   nom de la voix (défaut : première voix française installée)
#   -Rate    vitesse de la voix, de -10 à 10 (défaut 0)
param(
  [Parameter(Mandatory = $true)][string]$Text,
  [Parameter(Mandatory = $true)][string]$Out,
  [Parameter(Mandatory = $true)][string]$Ffmpeg,
  [int]$Paragraphs = 0,
  [string]$Voice = '',
  [int]$Rate = 0
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
$paras = (Get-Content -LiteralPath $Text -Raw -Encoding UTF8) -split "(\r?\n){2,}" | Where-Object { $_.Trim().Length -gt 0 -and $_ -notmatch '^\r?\n$' }
if ($Paragraphs -gt 0) { $paras = $paras | Select-Object -First $Paragraphs }
$full = ($paras | ForEach-Object { $_.Trim() }) -join "`r`n`r`n"
$dir = Split-Path -Parent $Out
New-Item -ItemType Directory -Force -Path $dir | Out-Null
$wav = [System.IO.Path]::ChangeExtension($Out, '.wav')
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer
if ($Voice) { $s.SelectVoice($Voice) }
else {
  $fr = $s.GetInstalledVoices() | Where-Object { $_.VoiceInfo.Culture.Name -eq 'fr-FR' } | Select-Object -First 1
  if (-not $fr) { throw 'Aucune voix française installée (Paramètres Windows › Heure et langue › Voix).' }
  $s.SelectVoice($fr.VoiceInfo.Name)
}
$s.Rate = $Rate
$s.SetOutputToWaveFile($wav)
$s.Speak($full)
$s.Dispose()
# Fichier de référence : le texte lu, pour mesurer le taux de mots reconnus.
Set-Content -LiteralPath ([System.IO.Path]::ChangeExtension($Out, '.txt')) -Value $full -Encoding UTF8
& $Ffmpeg -hide_banner -loglevel error -y -f lavfi -i 'color=c=black:s=320x180:r=5' -i $wav -c:v libx264 -preset ultrafast -pix_fmt yuv420p -c:a aac -b:a 64k -shortest $Out
if ($LASTEXITCODE -ne 0) { throw "ffmpeg a échoué ($LASTEXITCODE)" }
Remove-Item -LiteralPath $wav -Force
Write-Output "OK $Out"
