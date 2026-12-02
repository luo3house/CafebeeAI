module.exports = {
  root: true,
  extends: '@react-native',
  // packages/cafebeeai-runner is a standalone Node service (own tsconfig, Node globals, ESM) - it is not React
  // Native code and the RN ESLint config would flag every node: import.
  ignorePatterns: ['src/vendor', 'scripts', 'packages/cafebeeai-runner'],
};