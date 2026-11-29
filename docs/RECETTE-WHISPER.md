# Recette Whisper de bout en bout (module Vidéo, Windows)

Le smoke `videowhisper` vérifie la vraie chaîne : ffmpeg → PCM 16 kHz → morceaux de 300 s → worker Whisper
du moteur d'affichage (Transformers.js) → fiche Markdown. Il remplace un faux Ollama par un petit serveur local :
aucun vrai Claude ni vrai modèle Ollama n'est appelé. La fenêtre de test est hors écran.

## Lancer

```powershell
npm run build
$env:HUB_SMOKE_DIR = 'whisper-e2e'                 # dossier de données jetable : data/whisper-e2e (effacé au départ)
$env:HUB_VOICE_CACHE = '<dossier des modèles Whisper déjà téléchargés>'   # sinon le modèle est retéléchargé
$env:HUB_VIDEO_TOOLS_CACHE = '<dossier contenant ffmpeg.exe et yt-dlp.exe>' # sinon téléchargement réel (~100 Mo)
npx electron . --smoke=videowhisper
```

Variables facultatives :
- `HUB_VIDEO_QUICK=1` : saute la vidéo de plus de 5 min et l'annulation en plein morceau (≈ 1 min).
- `HUB_VIDEO_FIXTURES` : dossier des vidéos de test (défaut `data/video-fixtures`).

Sans `HUB_SMOKE_DIR`, ne rien lancer : le test écrirait dans les vrais dossiers du hub. Fin attendue : `SMOKE_OK`.
Les mesures sont aussi écrites dans `videowhisper-resultats.json` (dossier de données du smoke).

## Les vidéos de test

Générées au premier lancement, sans sous-titres, par `scripts/video-whisper/make-fixture.ps1` : voix française
Windows (SAPI) lisant `scripts/video-whisper/texte-fr.txt`, puis ffmpeg pour l'image et le son. Le texte lu sert de
référence. Deux vidéos : une courte (≈ 1 min 30) et une longue (≈ 5 min 50, donc deux morceaux de 300 s).
Nécessite une voix française installée (Paramètres › Heure et langue › Voix).

## Ce qui est vérifié

- Mots de la référence retrouvés (≥ 85 %) et précision, texte normalisé (accents, ponctuation).
- Horodatages : croissants, premier près de 0:00, décalage maximal par rapport à la position réelle des mots,
  dernier paragraphe fini vers la fin de la vidéo, aucun paragraphe de plus de 60 s.
- Vidéo longue : deux morceaux, progression « 1 sur 2 » puis « 2 sur 2 », décalage de 300 s correct à la jonction.
- Annulation pendant la conversion ffmpeg et en plein morceau Whisper : arrêt immédiat, aucun ffmpeg orphelin,
  dossier temporaire supprimé, moteur Whisper libéré (une analyse lancée juste après n'est pas ralentie).

## Mesures de référence (Windows, WebGPU, GPU libre)

| Vidéo | Mots retrouvés | Whisper | Décalage max. |
|---|---|---|---|
| 86 s | 94 % | ≈ 21 s | 0,9 s |
| 353 s (2 morceaux) | 94 % | ≈ 60 s | 6,7 s |

Si le GPU est occupé par autre chose (Ollama, jeu, Studio…), les durées peuvent être multipliées par 5 à 10 sans
que le test échoue : les seuils de durée sont relatifs à la première mesure du même lancement.
