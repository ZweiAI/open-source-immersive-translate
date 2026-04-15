import { defineConfig } from "wxt";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  modules: ["@wxt-dev/module-react"],
  srcDir: "src",
  vite: () => ({
    plugins: [tailwindcss()],
  }),
  manifest: {
    name: "Immersive Translate",
    description: "AI-powered immersive bilingual translation for web pages and YouTube subtitles",
    permissions: ["storage", "activeTab", "tabs"],
    host_permissions: ["*://*/*"],
  },
});
