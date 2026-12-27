/**
 * Helpers for testing the web interface and web plugins with tap. Import
 * this before anything that loads React or antd, it sets up the DOM.
 * @module web_ui/testing
 */
import "./dom.mjs";

export { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
export * from "./antd.mjs";
export * from "./control.mjs";
export * from "./details.mjs";
export * from "./menu.mjs";
export * from "./mod_pack.mjs";
export * from "./files.mjs";
export * from "./page.mjs";
export * from "./plugin.mjs";
export * from "./stylesheets.mjs";
export * from "./plugins.mjs";
export * from "./screen.mjs";
export * from "./table.mjs";
export * from "./upload.mjs";
