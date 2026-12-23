/**
 * Stand-ins for the Bun-only build APIs used by the code harvested from outside this project,
 * so ported files compile and run under Node.
 *
 * `feature()` is their bundler's dead code elimination: at build time the argument decides
 * which branch survives. Nothing is bundled here, so every gate is off and the plain branch
 * always runs. Keep this file tiny: it exists so a ported file never needs the argument
 * stripped out by hand.
 */
export const feature = (_name: string): false => false;
