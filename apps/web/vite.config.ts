import { defineConfig } from 'vite';

const REACT_VENDOR_PATTERN =
    /\/node_modules\/(react|react-dom|scheduler|react-router|react-router-dom|@tanstack\/)\//;
const MARKDOWN_VENDOR_PATTERN =
    /\/node_modules\/(react-markdown|remark-|rehype-|micromark|mdast-|hast-|unist-|unified|vfile|property-information|character-entities|decode-named-character-reference|html-url-attributes|comma-separated-tokens|space-separated-tokens|trim-lines|bail|trough|zwitch|is-plain-obj|devlop|ccount|longest-streak|markdown-table|escape-string-regexp|style-to-js|style-to-object|inline-style-parser)/;

export default defineConfig({
    base: './',
    build: {
        license: { fileName: 'third-party-licenses.txt' },
        rollupOptions: {
            output: {
                manualChunks(id) {
                    const normalized = id.replace(/\\/g, '/');
                    if (!normalized.includes('/node_modules/')) return undefined;
                    if (REACT_VENDOR_PATTERN.test(normalized)) return 'react-vendor';
                    if (MARKDOWN_VENDOR_PATTERN.test(normalized)) return 'markdown-vendor';
                    return undefined;
                },
            },
        },
    },
    server: { proxy: { '/api': 'http://127.0.0.1:3081' } },
});
