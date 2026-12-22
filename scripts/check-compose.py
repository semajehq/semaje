"""Check rendered Compose defaults without Docker or live network requests."""
import json
import sys

services = json.load(sys.stdin)['services']
probe = services['stt']['healthcheck']['test']
assert probe[:3] == ['CMD', 'python', '-c']
assert '/health/ready' in probe[3] and 'STT_API_TOKEN' in probe[3], (
    'STT readiness must authenticate when the operator enables the shared token'
)
compile(probe[3], '<stt readiness>', 'exec')

for name in ('postgres', 'api', 'frontend'):
    port, = services[name]['ports']
    assert port.get('host_ip') == '127.0.0.1', f'{name} must be loopback-only by default'

env = services['api']['environment']
binds = env.get('SEMAJE_PUBLISHED_BINDS', '').split(',')
assert binds == ['127.0.0.1', '127.0.0.1'], 'API must be told the published binds (single-user exposure guard)'
assert env.get('SEMAJE_ALLOW_UNAUTHENTICATED_NETWORK') == 'false', 'unauthenticated network opt-in must default off'
