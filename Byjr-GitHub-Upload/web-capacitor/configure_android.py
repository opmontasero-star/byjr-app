from pathlib import Path
from PIL import Image

BASE = Path(__file__).resolve().parent
manifest = BASE / "android" / "app" / "src" / "main" / "AndroidManifest.xml"
xml = manifest.read_text(encoding="utf-8")

perms = [
    "android.permission.INTERNET",
    "android.permission.ACCESS_NETWORK_STATE",
    "android.permission.ACCESS_WIFI_STATE",
    "android.permission.CHANGE_WIFI_STATE",
    "android.permission.CHANGE_WIFI_MULTICAST_STATE",
    "android.permission.BLUETOOTH",
    "android.permission.BLUETOOTH_ADMIN",
    "android.permission.BLUETOOTH_ADVERTISE",
    "android.permission.BLUETOOTH_CONNECT",
    "android.permission.CAMERA",
    "android.permission.RECORD_AUDIO",
    "android.permission.MODIFY_AUDIO_SETTINGS",
    "android.permission.VIBRATE",
    "android.permission.POST_NOTIFICATIONS",
    "android.permission.FOREGROUND_SERVICE",
    "android.permission.FOREGROUND_SERVICE_DATA_SYNC",
    "android.permission.RECEIVE_BOOT_COMPLETED",
    "android.permission.WAKE_LOCK",
    "android.permission.USE_FULL_SCREEN_INTENT",
    "android.permission.READ_CONTACTS",
    "android.permission.READ_MEDIA_IMAGES",
    "android.permission.READ_MEDIA_VIDEO",
    "android.permission.READ_EXTERNAL_STORAGE",
]
special_perms = [
    '    <uses-permission android:name="android.permission.BLUETOOTH_SCAN" android:usesPermissionFlags="neverForLocation" />',
    '    <uses-permission android:name="android.permission.NEARBY_WIFI_DEVICES" android:usesPermissionFlags="neverForLocation" />',
]
inject_lines = [f'    <uses-permission android:name="{p}" />' for p in perms if p not in xml]
for sp in special_perms:
    pname = sp.split('android:name="')[1].split('"')[0]
    if pname not in xml:
        inject_lines.append(sp)
inject = "\n".join(inject_lines)
if inject:
    xml = xml.replace("<application", inject + "\n\n    <application", 1)
if "android:usesCleartextTraffic" not in xml:
    xml = xml.replace("<application", '<application android:usesCleartextTraffic="true"', 1)
bg_components = """
        <service
            android:name=".ByjrBackgroundService"
            android:exported="false"
            android:foregroundServiceType="dataSync" />
        <receiver
            android:name=".ByjrBootReceiver"
            android:enabled="true"
            android:exported="true">
            <intent-filter>
                <action android:name="android.intent.action.BOOT_COMPLETED" />
                <action android:name="android.intent.action.MY_PACKAGE_REPLACED" />
            </intent-filter>
        </receiver>
"""
if "ByjrBackgroundService" not in xml:
    xml = xml.replace("</application>", bg_components + "    </application>", 1)
manifest.write_text(xml, encoding="utf-8")

# Inject Google Play Services Nearby Connections dependency into app/build.gradle
app_gradle = BASE / "android" / "app" / "build.gradle"
if app_gradle.exists():
    gtxt = app_gradle.read_text(encoding="utf-8")
    nearby_dep = "implementation 'com.google.android.gms:play-services-nearby:19.3.0'"
    if "play-services-nearby" not in gtxt:
        gtxt = gtxt.replace("dependencies {", f"dependencies {{\n    {nearby_dep}", 1)
        app_gradle.write_text(gtxt, encoding="utf-8")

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

# Copy custom Java sources (MainActivity + ByjrBackgroundService + ByjrBootReceiver)
java_dest_dir = BASE / "android" / "app" / "src" / "main" / "java" / "com" / "pager" / "chatapp"
if java_dest_dir.exists():
    for fname in ("MainActivity.java", "ByjrBackgroundService.java", "ByjrBootReceiver.java"):
        src_f = BASE / "native" / fname
        if src_f.exists():
            (java_dest_dir / fname).write_text(src_f.read_text(encoding="utf-8"), encoding="utf-8")

(BASE / "android" / "local.properties").write_text("sdk.dir=D\\:\\\\AndroidSdk\n", encoding="utf-8")
print("Android permissions, Nearby dependency, MainActivity, Byjr icons, and local.properties configured!")
