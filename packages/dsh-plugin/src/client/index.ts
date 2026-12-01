/**
 * DSH 评审面板浏览器入口：由 esbuild 打包为单文件 IIFE，供宿主以 classic script 加载。
 * 插件前端仅承载中央连接、项目接入、节点本地执行配置与内嵌中央工作台入口（SPEC §9.10）。
 */
import { createReviewPanel } from './connection-panel.js';
import { CSS } from './styles.js';
import type { ClientCtx, Loader, ReactLike } from './types.js';

const PACKAGE_ID = 'dsh-code-review';
const PANEL_ID = 'code-review';
const NS = 'dsh-code-review';

function createPlugin(require: (id: string) => unknown): unknown {
    const React = require('react') as ReactLike;
    const h = React.createElement;
    const ReviewPanel = createReviewPanel(React);

    return {
        inject: ['slots', 'locale'],
        apply(ctx: ClientCtx) {
            ctx.effect(
                () =>
                    ctx.locale.register(NS, {
                        zh: { nav: '评审' },
                        en: { nav: 'Review' },
                        ja: { nav: 'レビュー' },
                    }),
                'dsh-code-review: dictionaries',
            );
            ctx.effect(() => {
                const style = document.createElement('style');
                style.setAttribute('data-dsh-code-review', '');
                style.textContent = CSS;
                document.head.appendChild(style);
                return () => style.remove();
            }, 'dsh-code-review: styles');
            const t = ctx.locale.bind(NS);
            ctx.slots.inject('main', () => {
                const off = ctx.slots.register(
                    { name: 'main', key: PANEL_ID, locale: NS },
                    ReviewPanel,
                );
                return typeof off === 'function' ? off : undefined;
            });
            ctx.slots.inject('sidebar.panellist', () => {
                const off = ctx.slots.register(
                    {
                        name: 'sidebar.panellist',
                        id: PANEL_ID,
                        order: 40,
                        label: () => t('nav'),
                        locale: NS,
                    },
                    ({ size = 16 }: { size?: number }) =>
                        h(
                            'svg',
                            {
                                width: size,
                                height: size,
                                viewBox: '0 0 24 24',
                                fill: 'none',
                                stroke: 'currentColor',
                                strokeWidth: 1.6,
                                strokeLinecap: 'round',
                                strokeLinejoin: 'round',
                                'aria-hidden': true,
                            },
                            h('rect', { x: 2.5, y: 3.5, width: 19, height: 17, rx: 3 }),
                            h('path', { d: 'M7 9.5h10M7 13h4m2 2 2.5 2.5L19 14' }),
                        ),
                );
                return typeof off === 'function' ? off : undefined;
            });
        },
    };
}

const loader = (window as unknown as { __ModuleLoader__: Loader }).__ModuleLoader__;
loader.load({ id: PACKAGE_ID, factory: createPlugin });
