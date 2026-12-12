import httpx
import pytest

from realtime.config import Settings
from realtime.control import ControlClient


@pytest.mark.asyncio
async def test_transcript_retry_preserves_the_same_idempotent_turns(monkeypatch):
    bodies = []
    def handle(request):
        bodies.append(request.content)
        return httpx.Response(503 if len(bodies) < 3 else 200, json={'ok': len(bodies) == 3})
    http = httpx.AsyncClient(transport=httpx.MockTransport(handle))
    control = ControlClient(Settings(_env_file=None), http=http)
    await control.persist_turns('org', 'call', [{'sequenceNo': 1, 'speaker': 'caller', 'verbatimText': 'Please call tomorrow.'}])
    assert len(bodies) == 3
    assert bodies[0] == bodies[1] == bodies[2]


@pytest.mark.asyncio
async def test_transcript_auth_failure_is_visible_and_not_retried(monkeypatch, caplog):
    requests = []
    def handle(request):
        requests.append(request)
        return httpx.Response(401)
    http = httpx.AsyncClient(transport=httpx.MockTransport(handle))
    with pytest.raises(httpx.HTTPStatusError):
        await ControlClient(Settings(_env_file=None), http=http).persist_turns('org', 'call', [])
    assert len(requests) == 1
    assert 'Transcript persistence failed for call call' in caplog.text


@pytest.mark.asyncio
async def test_usage_failure_is_logged_without_risking_a_duplicate_charge(monkeypatch, caplog):
    requests = []
    def handle(request):
        requests.append(request)
        return httpx.Response(500)
    http = httpx.AsyncClient(transport=httpx.MockTransport(handle))
    await ControlClient(Settings(_env_file=None), http=http).persist_usage('org', 'call', [{'category': 'stt_seconds', 'quantity': 1, 'provider': 'whisper'}])
    assert len(requests) == 1
    assert 'Usage persistence failed for call call' in caplog.text
