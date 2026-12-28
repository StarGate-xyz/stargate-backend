import js from '@eslint/js';
import ts from 'typescript-eslint';

export default ts.config(
  { ignores: ['dist', 'reconciler', 'node_modules'] },
  js.configs.recommended,
  ...ts.configs.recommended,
  // TypeScript already checks this in src; scripts/ is plain Node.
  { files: ['scripts/**'], rules: { 'no-undef': 'off' } },
  { rules: {
    '@typescript-eslint/no-explicit-any': 'off',
    '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
  } },
);
