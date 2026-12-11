"""Tests for the ChainProof dashboard server and its in-browser serializer.

The dashboard's promise is that the browser does the checking, so these
tests pin down two things:
  * the server publishes data, never a precomputed hash or verdict, and the
    data it sends is byte-for-byte what verify.py hashes;
  * canonical.js, which the tamper test uses to re-hash edited decisions,
    writes exactly the bytes Python's json.dumps writes.
No network needed. Run from the repository root:  pytest tests
"""

import csv
import json
import os
import shutil
import subprocess
import sys

import pytest

pytest.importorskip("flask")
pytest.importorskip("web3")

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
LAYER = os.path.join(ROOT, "verification-layer")
DASHBOARD = os.path.join(LAYER, "dashboard")
CANONICAL_JS = os.path.join(DASHBOARD, "static", "js", "canonical.js")
sys.path.insert(0, LAYER)
sys.path.insert(0, DASHBOARD)

import dashboard_app  # noqa: E402
from verify import commitment_hash  # noqa: E402

HASH_LIKE_KEYS = {"hash", "commitment_hash", "keccak256", "verified", "verdict", "hash_ok", "signer_ok"}


@pytest.fixture(scope="module")
def client():
    return dashboard_app.app.test_client()


@pytest.fixture(scope="module")
def data(client):
    resp = client.get("/api/data")
    assert resp.status_code == 200
    return resp.get_json()


def test_api_publishes_data_not_verdicts(data):
    assert len(data["decisions"]) == 30
    for d in data["decisions"]:
        assert not HASH_LIKE_KEYS & set(d), "the server must not hand the browser a hash or verdict"
        # canonical is exactly the sorted, compact JSON of the payload shown
        assert d["canonical"] == json.dumps(json.loads(d["canonical"]), sort_keys=True, separators=(",", ":"))
        assert d["tx_hash"] and d["tx_hash"].startswith("0x")


def test_published_bytes_match_committed_hashes(data):
    """The bytes the browser hashes must give the hashes committed on-chain."""
    with open(os.path.join(LAYER, "results", "chainproof_commitments.csv")) as f:
        committed = {i: row["commitment_hash"].lower() for i, row in enumerate(csv.DictReader(f))}
    for d in data["decisions"]:
        ours = commitment_hash(json.loads(d["canonical"])).hex().lower()
        assert ours.removeprefix("0x") == committed[d["index"]].removeprefix("0x")


def test_pages_and_headers(client):
    page = client.get("/")
    assert page.status_code == 200
    html = page.get_data(as_text=True)
    assert 'property="og:image"' in html and "og-image.jpg" in html
    assert page.headers["X-Content-Type-Options"] == "nosniff"
    assert client.get("/healthz").get_data(as_text=True) == "ok"
    assert client.get("/static/og-image.jpg").status_code == 200


@pytest.mark.skipif(shutil.which("node") is None, reason="needs Node.js")
def test_canonical_js_matches_python(data):
    """canonical.js must reproduce json.dumps for every published decision and for awkward floats."""
    floats = [0.0, -0.0, 1.0, 50.0, 0.1, 1e-05, 0.0001, 1.5e-07, 123456789.125, 1e16, 2.5e22,
              63821.47265625, 0.95, 1 / 3, -42.0, 9007199254740993.0]
    extra = {"floats": floats, "text": "café \"quoted\" \\ tab\t", "nested": {"b": None, "a": [True, False]}}
    cases = [json.loads(d["canonical"]) for d in data["decisions"]] + [extra]
    expected = [json.dumps(c, sort_keys=True, separators=(",", ":")) for c in cases]
    script = (
        "const fs=require('fs');"
        f"require({json.dumps(CANONICAL_JS)});"
        "const cases=JSON.parse(fs.readFileSync(0,'utf8'));"
        "process.stdout.write(JSON.stringify(cases.map(globalThis.ChainProofCanonical.pyJson)));"
    )
    out = subprocess.run(["node", "-e", script], input=json.dumps(cases), capture_output=True, text=True, check=True)
    got = json.loads(out.stdout)
    for g, e in zip(got, expected):
        assert g == e
