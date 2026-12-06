import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
os.environ["TTS_TOKEN"] = "test-token-123"

import app as tts  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

client = TestClient(tts.app)


def test_health_no_token():
    r = client.get("/health")
    assert r.status_code == 200 and r.json()["ok"] is True


def test_synth_requires_token():
    assert client.post("/synthesize", json={"text": "привет"}).status_code == 401
    r = client.post("/synthesize", json={"text": "привет"}, headers={"Authorization": "Bearer nope"})
    assert r.status_code == 401


def test_synth_validation():
    h = {"Authorization": "Bearer test-token-123"}
    assert client.post("/synthesize", json={"text": "  "}, headers=h).status_code == 400
    assert client.post("/synthesize", json={"text": "a", "format": "wav"}, headers=h).status_code == 400
    big = "слово. " * 2000
    assert client.post("/synthesize", json={"text": big}, headers=h).status_code == 413


def test_synth_ok_with_fake_engine(monkeypatch):
    monkeypatch.setattr(tts, "synth_wav", lambda text: (b"RIFF", 3.0))
    monkeypatch.setattr(tts, "encode", lambda wav, fmt: (b"ID3fake", "audio/mpeg"))
    r = client.post("/synthesize", json={"text": "Привет"}, headers={"X-TTS-Token": "test-token-123"})
    assert r.status_code == 200
    assert r.content == b"ID3fake"
    assert r.headers["x-duration-sec"] == "3.0"


def test_busy_returns_429(monkeypatch):
    monkeypatch.setattr(tts, "QUEUE_WAIT", 0.01)
    tts._lock.acquire()
    try:
        r = client.post("/synthesize", json={"text": "Привет"}, headers={"X-TTS-Token": "test-token-123"})
        assert r.status_code == 429
    finally:
        tts._lock.release()


def test_store_roundtrip(monkeypatch):
    monkeypatch.setattr(tts, "synth_wav", lambda text: (b"RIFF", 3.0))
    monkeypatch.setattr(tts, "encode", lambda wav, fmt: (b"ID3fake", "audio/mpeg"))
    h = {"Authorization": "Bearer test-token-123"}
    r = client.post("/synthesize", json={"text": "Привет", "store": True}, headers=h)
    assert r.status_code == 200
    j = r.json()
    assert len(j["file_token"]) == 32 and j["file_name"].endswith(".mp3") and j["bytes"] == 7
    assert client.get(f"/files/{j['file_name']}").status_code == 401
    g = client.get(f"/files/{j['file_name']}", headers=h)
    assert g.status_code == 200 and g.content == b"ID3fake" and g.headers["content-type"] == "audio/mpeg"
    assert client.get("/files/../../etc", headers=h).status_code == 404
    assert client.get("/files/zz", headers=h).status_code == 404
    assert client.delete(f"/files/{j['file_token']}", headers=h).json()["deleted"] is True
    assert client.get(f"/files/{j['file_token']}", headers=h).status_code == 404


def test_store_ttl_and_cap(monkeypatch):
    monkeypatch.setattr(tts, "STORE_MAX_FILES", 2)
    tts._store.clear()
    a = tts.store_put(b"a", "audio/mpeg")
    b = tts.store_put(b"b", "audio/mpeg")
    c = tts.store_put(b"c", "audio/mpeg")
    assert len(tts._store) == 2 and tts.store_get(a) is None and tts.store_get(c)[0] == b"c"
    monkeypatch.setattr(tts, "STORE_TTL_SEC", -1)
    d = tts.store_put(b"d", "audio/mpeg")
    assert tts.store_get(d) is None
    assert b  # silence lint


def test_files_fetch_cap_and_rate(monkeypatch):
    h = {"Authorization": "Bearer test-token-123"}
    tts._store.clear(); tts._rate.clear()
    tok = tts.store_put(b"x", "audio/mpeg")
    for _ in range(3):
        assert client.get(f"/files/{tok}.mp3", headers=h).status_code == 200
    assert client.get(f"/files/{tok}.mp3", headers=h).status_code == 404
    monkeypatch.setattr(tts, "FILES_RATE_PER_MIN", 2)
    tts._rate.clear()
    codes = [client.get("/files/" + "a" * 32, headers=h).status_code for _ in range(3)]
    assert codes == [404, 404, 429]
