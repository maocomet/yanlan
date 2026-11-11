import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: ['.artifact-runtime/**', 'dist/', 'node_modules/', 'coverage/', 'ui/vendor/**', 'ui/spark-demo/dist-pet/**', 'apps/android-client/www/**', 'apps/android-client/android/**'],
  },
  ...tseslint.configs.recommended,
  {
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
    },
  },
);
