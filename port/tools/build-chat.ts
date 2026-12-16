// Build the product extension and its production CLI from the current sources before copying either into a release.
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dir, '../..');
const extension = join(root, 'port/extensions/kinoweft-chat');

export async function buildChatRelease(rustTarget?: string): Promise<string> {
	await Bun.$`npm ci --no-audit --no-fund`.cwd(extension);
	await Bun.$`npm run check`.cwd(extension);
	await Bun.$`npm run build`.cwd(extension);

	const cargo = Bun.which('cargo');
	if (!cargo) {
		throw new Error('cargo is required to package the KinoWeft CLI');
	}
	const args = [
		Bun.which('cargo-gc') ? 'gc' : undefined,
		'build',
		'--release',
		'--locked',
		'-p',
		'kinoweft_ai',
		'--bin',
		'kinoweft-cli',
		...(rustTarget ? ['--target', rustTarget] : []),
	].filter((arg): arg is string => arg !== undefined);
	const result = Bun.spawn([cargo, ...args], {
		cwd: join(root, 'native'),
		stdout: 'inherit',
		stderr: 'inherit',
	});
	if (await result.exited !== 0) {
		throw new Error('KinoWeft CLI release build failed');
	}
	const target = process.env.CARGO_TARGET_DIR ?? join(root, 'native/target');
	const file = join(target, ...(rustTarget ? [rustTarget] : []), 'release', process.platform === 'win32' ? 'kinoweft-cli.exe' : 'kinoweft-cli');
	if (!existsSync(file)) {
		throw new Error(`KinoWeft CLI release build did not produce ${file}`);
	}
	for (const asset of ['extension.cjs', 'chat.js', 'chat.css', 'ThirdPartyNotices.txt']) {
		if (!existsSync(join(extension, 'dist', asset))) {
			throw new Error(`KinoWeft Chat release build did not produce dist/${asset}`);
		}
	}
	return file;
}
