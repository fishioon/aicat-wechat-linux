import argparse
import hashlib
import http.server
import json
import os
from pathlib import Path
import subprocess
import sys
import threading
import time


def main():
    package = Path(__file__).resolve().parent.parent
    manifest = json.loads((package / 'package.json').read_text())
    parser = argparse.ArgumentParser()
    parser.add_argument('--aicat', default=str(package.parent / 'aicat'))
    parser.add_argument('--output')
    parser.add_argument('--skip-build', action='store_true')
    args = parser.parse_args()
    aicat = Path(args.aicat).resolve()
    os.chdir(package)
    output = Path(args.output).resolve() if args.output else package / 'build' / ('e2e-' + time.strftime('%Y%m%d-%H%M%S'))
    output.mkdir(parents=True, exist_ok=False)
    report = {'passed': False, 'extension': manifest['aicat']['id'], 'command': sys.argv, 'stages': {}, 'coverage': 'Actual external NPM package from a local registry, isolated aicat desktop e2e build with headless Chromium, Webox HTTP protocol fixture and Codex app-server protocol fixture; no live WeChat account or real delivery'}
    if not args.skip_build:
        subprocess.run(['make', 'e2e-build'], cwd=aicat, check=True)
    runtime = aicat / 'bin/channel-host'
    desktop = aicat / 'bin/aicat-e2e'
    artifacts = json.loads(subprocess.check_output(['npm', 'pack', '--ignore-scripts', '--json', '--pack-destination', str(output)], cwd=package))
    archive = (output / artifacts[0]['filename']).read_bytes()

    class Registry(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path.endswith('.tgz'):
                self.send_response(200)
                self.end_headers()
                self.wfile.write(archive)
                return
            origin = 'http://127.0.0.1:' + str(self.server.server_address[1])
            body = json.dumps({'name': manifest['name'], 'dist-tags': {'latest': manifest['version']}, 'versions': {manifest['version']: {**manifest, 'dist': {'tarball': origin + '/package.tgz', 'shasum': hashlib.sha1(archive).hexdigest()}}}}).encode()
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args):
            pass

    registry = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Registry)
    threading.Thread(target=registry.serve_forever, daemon=True).start()
    env = {**os.environ, 'AICAT_E2E_PLUGIN_REGISTRY': 'http://127.0.0.1:' + str(registry.server_address[1]), 'AICAT_E2E_BACKGROUND': '1', 'AICAT_BUILD_BUN': str(runtime / 'bun'), 'AICAT_PLAYWRIGHT': str(aicat / 'e2e/node_modules/playwright')}
    try:
        case = 'wechat-linux'
        destination = output / case
        command = ['node', 'e2e/' + case + '.cjs', str(desktop), str(runtime / 'bun'), str(destination)]
        print('E2E: ' + case, flush=True)
        log = output / (case + '.log')
        with log.open('w') as stream:
            result = subprocess.run(command, env=env, stdout=stream, stderr=subprocess.STDOUT)
        subreport = destination / 'report.json'
        passed = result.returncode == 0 and subreport.exists() and json.loads(subreport.read_text()).get('passed') is True
        report['stages'][case] = {'passed': passed, 'command': command, 'report': str(subreport), 'log': str(log)}
        if not passed:
            print(log.read_text()[-5000:], flush=True)
        report['passed'] = passed
    finally:
        registry.shutdown()
        registry.server_close()
        report['package'] = {'name': manifest['name'], 'version': manifest['version'], 'archiveSHA256': hashlib.sha256(archive).hexdigest()}
        report['sources'] = {str(p.relative_to(package)): hashlib.sha256(p.read_bytes()).hexdigest() for p in package.rglob('*') if p.is_file() and not {'.git', 'build', 'node_modules', '__pycache__'}.intersection(p.relative_to(package).parts)}
        report['binaries'] = {str(p): hashlib.sha256(p.read_bytes()).hexdigest() for p in (desktop, runtime / 'bun')}
        (output / 'report.json').write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n')
        print(json.dumps({'passed': report['passed'], 'artifacts': str(output)}, ensure_ascii=False), flush=True)
    if not report['passed']:
        raise SystemExit(1)


if __name__ == '__main__':
    main()
