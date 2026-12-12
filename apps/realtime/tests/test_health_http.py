from realtime.health_http import configured_health_port, start_port_health_server


def test_health_port_is_optional_without_railway():
    assert configured_health_port({}) is None
    assert start_port_health_server({}) is None


def test_health_server_answers_on_injected_port():
    import http.client
    import socket

    probe = socket.socket()
    probe.bind(("127.0.0.1", 0))
    free_port = probe.getsockname()[1]
    probe.close()

    server = start_port_health_server({"PORT": str(free_port)})
    assert server is not None
    host, port = server.server_address
    try:
        conn = http.client.HTTPConnection(host, port, timeout=2)
        conn.request("GET", "/")
        res = conn.getresponse()
        body = res.read()
        conn.close()
        assert res.status == 200
        assert body == b"ok"
    finally:
        server.shutdown()
        server.server_close()
