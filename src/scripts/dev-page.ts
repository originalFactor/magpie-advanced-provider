import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import { createServer, normalizePath } from "vite";
import { startService } from "../lib/page-service.ts";
import { serviceDirectory } from "../lib/service-contract.ts";
import { classicPageScripts } from "../lib/page-build.ts";

const directory = serviceDirectory() + "-dev";
let restarting: PromiseWithResolvers<void> | undefined;
function launch(port: number) {
  return startService(directory, port, false, (_, restart) => {
    if (restart) restarting ??= Promise.withResolvers<void>();
  });
}

let service = await launch(0);
const target = `http://127.0.0.1:${service.port}`;
const vite = await createServer({
  configFile: false,
  root: "page",
  publicDir: false,
  define: {
    __VUE_OPTIONS_API__: true,
    __VUE_PROD_DEVTOOLS__: false,
    __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: false,
  },
  resolve: { alias: { "/src": normalizePath(resolve("src")) } },
  server: {
    host: "127.0.0.1",
    cors: false,
    forwardConsole: false,
    proxy: {
      "^/presets\\.js$": { target, changeOrigin: true },
      "/api/": {
        target, changeOrigin: true,
        bypass(req) {
          if (req.headers.origin !== `http://${req.headers.host}`) return false;
          req.headers.origin = target;
        },
      },
    },
  },
  plugins: [
    tailwindcss(),
    {
      name: "advanced-provider-page",
      transformIndexHtml: {
        order: "pre",
        async handler(html, context) {
          if (context.path !== "/index.html") return html;
          // 复用服务注入的页面令牌，重启后重新请求 index.html 即可刷新。
          await restarting?.promise;
          const response = await fetch(target + "/index.html");
          if (!response.ok) throw new Error("读取配置页失败");
          html = await response.text();
          for (const name of classicPageScripts) {
            html = html.replace(`src="${name}.js"`, `type="module" src="/src/page/${name}.ts"`);
          }
          return html.replace("</head>", '<link rel="icon" href="data:,"></head>')
            .replace('href="style.css"', 'href="/src/page/editor/styles.css"')
            .replace('src="editor/app.js"', 'type="module" src="/src/page/editor/main.ts"');
        },
      },
    },
  ],
});

try {
  await vite.listen();
  vite.printUrls();
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, () => { void service.close(true); });
  }
  await service.closed;
  while (restarting) {
    service = await launch(service.port);
    restarting.resolve();
    restarting = undefined;
    await service.closed;
  }
} finally {
  await vite.close();
  await service.close(true);
}
