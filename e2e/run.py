import argparse
import json
import os
from pathlib import Path
import subprocess
import tempfile


def run(aicat, output, binary, skip_build, mode):
    scope = {
        'registration': 'AICat HTTP 渠道配置',
        'managed': 'Linux 微信托管插件与模拟 HTTP 服务',
        'media': 'Linux 微信群文件、WXGF 长图、动图和原生 GIF 的 Room 媒体读取',
        'files': 'Linux 微信容器服务、模拟消息库、托管插件和 Room 附件读取',
    }[mode]
    scenario = 'files' if mode in ('files', 'media') else 'registration'
    desktop = Path(binary).resolve() if binary else aicat / 'bin/aicat-e2e'
    report = {
        'scope': scope,
        'passed': False,
        'liveAcceptance': 'not_run',
        'desktop': str(desktop),
    }
    try:
        with (output / f'{scenario}.log').open('w') as log:
            if not binary and not skip_build:
                subprocess.run(['make', 'e2e-build'], cwd=aicat, check=True,
                               stdout=log, stderr=subprocess.STDOUT)
            subprocess.run(
                ['node', f'e2e/{scenario}.cjs', str(desktop), str(output / 'desktop'), str(aicat), mode],
                env={**os.environ, 'AICAT_PLAYWRIGHT': str(aicat / 'e2e/node_modules/playwright')},
                stdout=log, stderr=subprocess.STDOUT, check=True,
            )
        result = json.loads((output / 'desktop/report.json').read_text())
        report['checks'] = result['checks']
        report['passed'] = result['passed'] is True
    except (OSError, subprocess.CalledProcessError, ValueError, KeyError) as error:
        report['error'] = str(error)
    finally:
        (output / 'report.json').write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n')
        print(json.dumps({**report, 'artifacts': str(output)}, ensure_ascii=False))
    return 0 if report['passed'] else 1


def main():
    package = Path(__file__).resolve().parent.parent
    parser = argparse.ArgumentParser()
    parser.add_argument('--aicat', default=str(package.parent / 'aicat'))
    parser.add_argument('--output')
    parser.add_argument('--skip-build', action='store_true')
    parser.set_defaults(mode='managed')
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument('--media-only', dest='mode', action='store_const', const='media',
                       help='验证隔离文件、图片和表情的 MCP 读取与回复，需要带 libx265 的 ffmpeg')
    modes.add_argument('--files-only', dest='mode', action='store_const', const='files',
                       help='仅验证隔离群文件读取和 MCP 回复')
    modes.add_argument('--registration-only', dest='mode', action='store_const', const='registration',
                       help='仅检查 AICat HTTP 渠道配置，不启用渠道或登录微信')
    parser.add_argument('--desktop', help='注册检查使用的 AICat E2E 可执行文件')
    args = parser.parse_args()
    aicat = Path(args.aicat).resolve()
    if args.desktop and args.mode != 'registration':
        parser.error('--desktop 仅用于 --registration-only')
    desktop_binary = Path(args.desktop).resolve() if args.desktop else None
    output = Path(args.output).resolve() if args.output else None
    os.chdir(package)
    if output:
        try:
            output.mkdir(mode=0o700, parents=True, exist_ok=False)
        except FileExistsError:
            parser.error(f'输出目录已存在，已保留原有文件：{output}')
    else:
        (package / 'build').mkdir(exist_ok=True)
        output = Path(tempfile.mkdtemp(prefix='e2e-', dir=package / 'build'))
    raise SystemExit(run(aicat, output, desktop_binary, args.skip_build, args.mode))


if __name__ == '__main__':
    main()
