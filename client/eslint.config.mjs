import js from '@eslint/js';
import globals from 'globals';
import react from 'eslint-plugin-react';
import reactHooks from 'eslint-plugin-react-hooks';

// react-scripts used to lint during `build` with eslint-config-react-app and
// fail CI on warnings. This config keeps an equivalent gate as an explicit
// `npm run lint` step, without the deprecated preset's vulnerable deps.
export default [
  {
    // react-scripts only linted the files webpack built, so test-only modules
    // were never part of the gate. Keep that same scope: the suite covers
    // tests, the lint gate covers shipped source.
    ignores: [
      'build/**',
      'android/**',
      'ios/**',
      'node_modules/**',
      'reports/**',
      'coverage/**',
      'src/**/__tests__/**',
      'src/**/*.test.js',
      'src/**/*.test.jsx',
      'src/**/*.spec.js',
      'src/**/*.spec.jsx',
      'src/setupTests.js',
      'src/test-utils.js',
    ],
  },
  js.configs.recommended,
  {
    files: ['src/**/*.{js,jsx}'],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'module',
      globals: {
        ...globals.browser,
        ...globals.node,
        ...globals.jest,
      },
      parserOptions: {
        ecmaFeatures: { jsx: true },
      },
    },
    plugins: {
      react,
      'react-hooks': reactHooks,
    },
    settings: {
      react: { version: 'detect' },
    },
    rules: {
      ...react.configs.recommended.rules,
      // Only the two rules react-scripts enforced. The plugin's newer
      // "recommended" set adds React Compiler diagnostics that flag long-
      // standing, working patterns across the app.
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'error',
      'react/no-unescaped-entities': 'off',
      'react/react-in-jsx-scope': 'off',
      'react/prop-types': 'off',
      'react/display-name': 'off',
      'no-unused-vars': ['error', {
        args: 'none',
        caughtErrors: 'none',
        ignoreRestSiblings: true,
        varsIgnorePattern: '^_',
      }],
      'no-empty': ['error', { allowEmptyCatch: true }],
      'no-prototype-builtins': 'off',
    },
  },
];
