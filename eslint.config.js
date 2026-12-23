import js from '@eslint/js';
import globals from 'globals';
import prettierConfig from 'eslint-config-prettier';
import unicornPlugin from 'eslint-plugin-unicorn';
import boundariesPlugin from 'eslint-plugin-boundaries';

export default [
    {
        ignores: [
            'node_modules/**',
            'dist/**',
            'build/**',
            '.git/**',
            'tools/summary-eval/local/**',
        ],
    },
    js.configs.recommended,
    prettierConfig,
    {
        files: ['src/**/*.js'],
        plugins: {
            unicorn: unicornPlugin,
            boundaries: boundariesPlugin,
        },
        languageOptions: {
            ecmaVersion: 2022,
            sourceType: 'module',
            globals: {
                ...globals.browser,
                SillyTavern: 'readonly',
                toastr: 'readonly',
                jQuery: 'readonly',
                $: 'readonly',
            },
        },
        settings: {
            'boundaries/elements': [
                { type: 'constants', pattern: 'src/foundation/constants.js' },
                {
                    type: 'constants',
                    pattern: [
                        'src/foundation/prompt-constants.js',
                        'src/foundation/prompt-parts.js',
                    ],
                },
                { type: 'context', pattern: 'src/foundation/context.js' },
                { type: 'logger', pattern: 'src/foundation/logger.js' },
                { type: 'retry', pattern: 'src/foundation/retry.js' },
                {
                    type: 'state',
                    pattern: ['src/foundation/settings.js', 'src/foundation/chat-store.js'],
                },
                { type: 'core', pattern: 'src/core/*.js' },
                { type: 'feature', pattern: 'src/features/*.js' },
                { type: 'entry', pattern: 'src/entry/*.js' },
            ],
        },
        rules: {
            // Naming conventions (enforces AGENTS.md standards)
            camelcase: [
                'error',
                {
                    properties: 'never',
                    ignoreDestructuring: true,
                    allow: ['^event_types$', '^chat_metadata$'],
                },
            ],
            'new-cap': ['error', { capIsNew: false }],

            // Complexity limits
            complexity: ['warn', { max: 15 }],
            'max-depth': ['warn', { max: 4 }],
            'max-lines': ['warn', { max: 1000, skipBlankLines: true, skipComments: true }],
            'max-lines-per-function': [
                'warn',
                { max: 80, skipBlankLines: true, skipComments: true },
            ],
            'max-params': ['warn', { max: 4 }],

            // Project style (documented in AGENTS.md)
            // `indent`, `quotes` formatting is delegated to Prettier via eslint-config-prettier
            semi: ['error', 'always'],
            'no-unused-vars': [
                'error',
                {
                    argsIgnorePattern: '^_',
                    varsIgnorePattern: '^_',
                    caughtErrorsIgnorePattern: '^_',
                },
            ],
            'no-console': 'off', // extension prints to browser console for debugging

            // Quality
            'no-var': 'error',
            'prefer-const': 'error',
            eqeqeq: ['error', 'always'],
            curly: ['error', 'all'],
            'no-implicit-globals': 'error',

            // Technical debt tracking
            'unicorn/expiring-todo-comments': [
                'warn',
                {
                    allowWarningComments: false,
                    ignore: [],
                    terms: ['todo', 'fixme', 'xxx', 'hack'],
                },
            ],

            // Module boundary enforcement: foundation -> core -> feature -> entry
            'boundaries/element-types': [
                'warn',
                {
                    default: 'disallow',
                    rules: [
                        { from: 'constants', allow: ['constants'] },
                        { from: 'context', allow: ['constants', 'context'] },
                        { from: 'logger', allow: ['constants', 'context', 'logger'] },
                        { from: 'retry', allow: ['constants', 'context', 'retry'] },
                        {
                            from: 'state',
                            allow: ['constants', 'context', 'logger', 'state'],
                        },
                        {
                            from: 'core',
                            allow: ['constants', 'context', 'logger', 'retry', 'state', 'core'],
                        },
                        {
                            from: 'feature',
                            allow: ['constants', 'context', 'logger', 'state', 'core', 'feature'],
                        },
                        {
                            from: 'entry',
                            allow: [
                                'constants',
                                'context',
                                'logger',
                                'retry',
                                'state',
                                'core',
                                'feature',
                                'entry',
                            ],
                        },
                    ],
                },
            ],
        },
    },
    {
        files: ['tests/**/*.js'],
        languageOptions: {
            ecmaVersion: 2022,
            sourceType: 'module',
            globals: {
                ...globals.node,
            },
        },
        rules: {
            'max-lines-per-function': 'off',
            'max-lines': 'off',
            complexity: 'off',
            'unicorn/expiring-todo-comments': 'off',
        },
    },
    {
        files: [
            'scripts/**/*.js',
            '.husky/**/*.js',
            '.husky/**/*.mjs',
            'proto/**/*.mjs',
            'tools/summary-eval/**/*.js',
        ],
        languageOptions: {
            ecmaVersion: 2022,
            sourceType: 'module',
            globals: {
                ...globals.node,
            },
        },
        rules: {
            'max-lines-per-function': 'off',
            'max-lines': 'off',
            complexity: 'off',
            'unicorn/expiring-todo-comments': 'off',
        },
    },
    {
        files: ['*.js'],
        ignores: ['src/**'],
        plugins: {
            unicorn: unicornPlugin,
        },
        languageOptions: {
            ecmaVersion: 2022,
            sourceType: 'module',
            globals: {
                ...globals.browser,
                SillyTavern: 'readonly',
                toastr: 'readonly',
                jQuery: 'readonly',
                $: 'readonly',
            },
        },
        rules: {
            camelcase: [
                'error',
                {
                    properties: 'never',
                    ignoreDestructuring: true,
                    allow: ['^event_types$', '^chat_metadata$'],
                },
            ],
            'new-cap': ['error', { capIsNew: false }],
            complexity: ['warn', { max: 15 }],
            'max-depth': ['warn', { max: 4 }],
            semi: ['error', 'always'],
            'no-unused-vars': [
                'error',
                {
                    argsIgnorePattern: '^_',
                    varsIgnorePattern: '^_',
                    caughtErrorsIgnorePattern: '^_',
                },
            ],
            'no-console': 'off',
            'no-var': 'error',
            'prefer-const': 'error',
            eqeqeq: ['error', 'always'],
            curly: ['error', 'all'],
            'no-implicit-globals': 'error',
            'unicorn/expiring-todo-comments': [
                'warn',
                {
                    allowWarningComments: false,
                    ignore: [],
                    terms: ['todo', 'fixme', 'xxx', 'hack'],
                },
            ],
        },
    },
];
