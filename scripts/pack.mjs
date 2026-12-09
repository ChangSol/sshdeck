// 앱 번들을 만들고 보안 퓨즈를 설정한다: npm run pack
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { packager } from '@electron/packager';
import { flipFuses, FuseVersion, FuseV1Options } from '@electron/fuses';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const [out] = await packager({
  dir: root,
  name: 'SSHDeck',
  platform: 'darwin',
  arch: 'arm64',
  out: path.join(root, 'dist'),
  overwrite: true,
  asar: true,
  appBundleId: 'local.sshdeck.app',
  ignore: [/^\/(dist|test|scripts)($|\/)/, /^\/\.(npmrc|gitignore)$/],
});

const appPath = path.join(out, 'SSHDeck.app');
await flipFuses(appPath, {
  version: FuseVersion.V1,
  resetAdHocDarwinSignature: true,
  // 앱 실행 파일을 일반 Node 처럼 써서 임의 스크립트를 앱 권한(Keychain 접근 포함)으로 돌리는 경로를 막는다.
  [FuseV1Options.RunAsNode]: false,
  [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
  [FuseV1Options.EnableNodeCliInspectArguments]: false,
  // 앱 코드(app.asar)가 바뀌면 실행을 거부한다.
  [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
  [FuseV1Options.OnlyLoadAppFromAsar]: true,
});
console.log(`built: ${appPath}`);
