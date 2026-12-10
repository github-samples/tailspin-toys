import { createRequire } from 'node:module';
import { describe, it, expect } from 'vitest';
import { optimize } from 'svgo';

const requireSvgo = createRequire(import.meta.resolve('svgo'));
const commonJs: typeof import('svgo') = requireSvgo('svgo');
const optimizers: [string, typeof optimize][] = [
    ['ESM', optimize],
    ['CommonJS', commonJs.optimize],
];

describe.each(optimizers)('SVGO %s selector compatibility', (_name, optimizeSvg) => {
    it('inlines structural and attribute selectors without losing SVG case sensitivity', () => {
        const svg = '<svg><style>g > rect:nth-child(odd)[data-kind="target"]{fill:red}linearGradient{color:blue}</style><g><rect data-kind="target"/><rect data-kind="other"/><rect data-kind="target"/></g><linearGradient/><lineargradient/></svg>';

        const result = optimizeSvg(svg, {
            plugins: [{ name: 'inlineStyles', params: { onlyMatchedOnce: false } }],
        });
        expect(result.data).toBe('<svg><g><rect data-kind="target" style="fill:red"/><rect data-kind="other"/><rect data-kind="target" style="fill:red"/></g><linearGradient style="color:blue"/><lineargradient/></svg>');
    });

    it('removes CSS-hidden elements while preserving visible descendants of hidden groups', () => {
        const svg = '<svg><style>.hidden{display:none}</style><rect class="hidden" width="10" height="10"/><g visibility="hidden"><rect width="10" height="10"/><circle visibility="visible" r="5"/></g></svg>';

        const result = optimizeSvg(svg, { plugins: ['removeHiddenElems'] });

        expect(result.data).toBe('<svg><style>.hidden{display:none}</style><g visibility="hidden"><circle visibility="visible" r="5"/></g></svg>');
    });

    it('matches escaped selector delimiters as literal SVG class names', () => {
        const svg = '<svg><style>.scope\\{\\} {fill:red}</style><rect class="scope{}"/><rect class="scope"/></svg>';

        const result = optimizeSvg(svg, { plugins: ['inlineStyles'] });

        expect(result.data).toBe('<svg><rect class="scope{}" style="fill:red"/><rect class="scope"/></svg>');
    });
});
