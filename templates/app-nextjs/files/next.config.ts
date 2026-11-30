import { fileURLToPath } from 'node:url';
import type { NextConfig } from 'next';

// The workspace root, two levels up from this app; under `plx umbrella` it is the umbrella's,
// where the dependencies are then installed.
const root = process.env.PLX_UMBRELLA_ROOT || fileURLToPath(new URL('../../', import.meta.url));

const nextConfig: NextConfig = {
  output: 'standalone',
  // The build ID is Turbo's hash of this app's build task, which carries the platform (turbo.json).
  // A build started outside Turbo, or outside mise, which sets PLX_PLATFORM, would get another ID.
  generateBuildId: () => {
    const { TURBO_HASH, PLX_PLATFORM } = process.env;
    if (!TURBO_HASH || !PLX_PLATFORM)
      throw new Error(
        `build through \`mise build\`, which sets TURBO_HASH and PLX_PLATFORM: TURBO_HASH=${TURBO_HASH ?? ''} PLX_PLATFORM=${PLX_PLATFORM ?? ''}`,
      );
    return TURBO_HASH;
  },
  // `check` is the type gate. The build's inputs need not hold every file the app's tsconfig.json
  // includes, its tests among them, so a type check here could fail a miss where a hit of one hash passes.
  typescript: { ignoreBuildErrors: true },
  outputFileTracingRoot: root,
  turbopack: { root },
};

export default nextConfig;
