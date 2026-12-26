from pathlib import Path
from PIL import Image

BASE = Path(__file__).resolve().parent
manifest = BASE / "android" / "app" / "src" / "main" / "AndroidManifest.xml"
xml = manifest.read_text(encoding="utf-8")

perms = [
    "android.permission.INTERNET",
    "android.permission.ACCESS_NETWORK_STATE",
    "android.permission.CAMERA",
    "android.permission.RECORD_AUDIO",
    "android.permission.MODIFY_AUDIO_SETTINGS",
    "android.permission.VIBRATE",
    "android.permission.POST_NOTIFICATIONS",
    "android.permission.READ_MEDIA_IMAGES",
    "android.permission.READ_MEDIA_VIDEO",
    "android.permission.READ_EXTERNAL_STORAGE",
]
inject = "\n".join(f'    <uses-permission android:name="{p}" />' for p in perms if p not in xml)
if inject:
    xml = xml.replace("<application", inject + "\n\n    <application", 1)
if "android:usesCleartextTraffic" not in xml:
    xml = xml.replace("<application", '<application android:usesCleartextTraffic="true"', 1)
manifest.write_text(xml, encoding="utf-8")

logo = Image.open(BASE / "www" / "assets" / "logo.jpg").convert("RGBA")
res_dir = BASE / "android" / "app" / "src" / "main" / "res"
sizes = {
    "mipmap-mdpi": 48,
    "mipmap-hdpi": 72,
    "mipmap-xhdpi": 96,
    "mipmap-xxhdpi": 144,
    "mipmap-xxxhdpi": 192,
}
for folder, sz in sizes.items():
    d = res_dir / folder
    d.mkdir(parents=True, exist_ok=True)
    resized = logo.resize((sz, sz), Image.LANCZOS)
    for name in ("ic_launcher.png", "ic_launcher_round.png", "ic_launcher_foreground.png"):
        resized.save(d / name, format="PNG")

(BASE / "android" / "local.properties").write_text("sdk.dir=D\\:\\\\AndroidSdk\n", encoding="utf-8")
print("Android permissions, Byjr icons, and local.properties configured!")
