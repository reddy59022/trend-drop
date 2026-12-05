// Only Jest uses Babel now (Vite compiles with esbuild/rolldown). preset-env
// targets the current Node so tests do not pay for browser transpilation.
module.exports = {
  presets: [
    ['@babel/preset-env', { targets: { node: 'current' } }],
    ['@babel/preset-react', { runtime: 'automatic' }],
  ],
};
