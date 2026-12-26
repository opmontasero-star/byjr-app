import os
import tempfile

os.environ["PAGER_DATA_DIR"] = tempfile.mkdtemp(prefix="pager_test_db_")
os.environ["PAGER_UPLOAD_DIR"] = tempfile.mkdtemp(prefix="pager_test_up_")
os.environ["PAGER_RELEASES_DIR"] = tempfile.mkdtemp(prefix="pager_test_rel_")

from fastapi.testclient import TestClient
from backend.main import app


def run_tests():
    client = TestClient(app)

    # 1. Health & Official APK Download Landing Page
    r = client.get("/api/health")
    assert r.status_code == 200
    r = client.get("/")
    assert r.status_code == 200 and "Byjr-Pager.apk" in r.text

    # 1b. Official Verified Owner Account Login + APK Upload & Download
    owner_lg = client.post("/api/auth/login", json={"pager_number": "100000001", "password": "ByjrAdmin2026"})
    assert owner_lg.status_code == 200
    owner_data = owner_lg.json()
    assert owner_data["user"]["is_verified"] is True and owner_data["user"]["is_owner"] is True
    h_owner = {"Authorization": f"Bearer {owner_data['token']}"}

    apk_up = client.post(
        "/api/owner/upload-apk",
        headers=h_owner,
        files={"file": ("Byjr-Pager.apk", b"PK" + b"\x00" * 2048, "application/vnd.android.package-archive")},
    )
    assert apk_up.status_code == 200
    apk_dl = client.get("/download/Byjr-Pager.apk")
    assert apk_dl.status_code == 200 and len(apk_dl.content) > 1024

    # 2. Register 2 users -> verify unique 9-digit numbers
    u1 = client.post("/api/auth/register", json={"display_name": "أحمد", "password": "pass1234"}).json()
    u2 = client.post("/api/auth/register", json={"display_name": "سارة", "password": "pass5678"}).json()
    n1, n2 = u1["user"]["pager_number"], u2["user"]["pager_number"]
    assert len(n1) == 9 and n1.isdigit()
    assert len(n2) == 9 and n2.isdigit() and n1 != n2
    h1 = {"Authorization": f"Bearer {u1['token']}"}
    h2 = {"Authorization": f"Bearer {u2['token']}"}

    # 3. Login check
    lg = client.post("/api/auth/login", json={"pager_number": n1, "password": "pass1234"})
    assert lg.status_code == 200

    # 4. Add unregistered contact MUST FAIL (404)
    bad = client.post("/api/contacts", headers=h1, json={"saved_name": "وهمي", "pager_number": "999999999"})
    assert bad.status_code == 404, f"Expected 404, got {bad.status_code}"

    # 5. Add registered contact MUST SUCCEED
    ok_c = client.post("/api/contacts", headers=h1, json={"saved_name": "سارة", "pager_number": n2})
    assert ok_c.status_code == 200

    # 6. Direct chat + text + voice/image media + per-message deletion
    dc = client.post("/api/conversations/direct", headers=h1, json={"pager_number": n2}).json()
    cid = dc["conversation"]["id"]
    m1 = client.post(f"/api/conversations/{cid}/messages", headers=h1, json={"content": "مرحباً سارة!"}).json()
    assert m1["message"]["content"] == "مرحباً سارة!"
    m2 = client.post(f"/api/conversations/{cid}/messages", headers=h1, json={"content": "رسالة للحذف"}).json()
    del_m = client.post(
        f"/api/conversations/{cid}/messages/delete-bulk",
        headers=h1,
        json={"message_ids": [m2["message"]["id"]]},
    )
    assert del_m.status_code == 200 and m2["message"]["id"] in del_m.json()["deleted_ids"]

    # 6b. Verify Admin Bot auto-welcome + Owner Broadcast via Admin Bot
    u1_convs = client.get("/api/conversations", headers=h1).json()["conversations"]
    bot_conv = next((c for c in u1_convs if c["title"] == "Admin Bot" and c["is_verified"]), None)
    assert bot_conv is not None, "Expected automatic Admin Bot welcome conversation"
    bc = client.post(
        "/api/owner/broadcast",
        headers=h_owner,
        json={"content": "تحديث جديد متاح الآن!", "include_download_link": True},
    )
    assert bc.status_code == 200 and bc.json()["sent_count"] >= 2
    mv = client.post(
        f"/api/conversations/{cid}/media",
        headers=h1,
        data={"msg_type": "voice", "duration": "3.5"},
        files={"file": ("v.webm", b"RIFFDATA", "audio/webm")},
    )
    assert mv.status_code == 200

    # 7. Saved messages (رسائل شخصية) self-chat
    sc = client.post("/api/conversations/self", headers=h1).json()
    assert sc["conversation"]["type"] == "self"

    # 8. Group chat
    gc = client.post(
        "/api/conversations/group",
        headers=h1,
        json={"title": "مجموعة العمل", "member_numbers": [n2]},
    ).json()
    assert gc["conversation"]["type"] == "group" and len(gc["conversation"]["members"]) == 2

    # 9. Block & Unblock enforcement
    client.post(f"/api/blocks/{u2['user']['id']}", headers=h1)
    blocked_send = client.post(f"/api/conversations/{cid}/messages", headers=h2, json={"content": "هل تسمعني؟"})
    assert blocked_send.status_code == 403
    client.delete(f"/api/blocks/{u2['user']['id']}", headers=h1)

    # 10. Call logging + timestamps
    call_res = client.post("/api/calls/start", headers=h1, json={"target_pager_number": n2, "call_type": "video"})
    assert call_res.status_code == 200
    calls = client.get("/api/calls", headers=h1).json()["calls"]
    assert len(calls) >= 1 and calls[0]["call_type"] == "video"

    # 11. Storage stats + Settings update + Bulk delete
    st = client.get("/api/storage", headers=h1).json()
    assert st["voice_count"] >= 1
    pr = client.put("/api/profile", headers=h1, json={"settings": {"theme": "light", "wallpaper": "ocean"}})
    assert pr.status_code == 200 and pr.json()["user"]["settings"]["theme"] == "light"
    bd = client.post("/api/conversations/delete-bulk", headers=h1, json={"delete_all": True})
    assert bd.status_code == 200

    print(f"ALL 11 END-TO-END PAGER TESTS PASSED! Sample 9-digit numbers: {n1}, {n2}")


if __name__ == "__main__":
    run_tests()
