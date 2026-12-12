/**
 * 让 Node 直接加载 .ts 源码时也能解析「无扩展名」的相对导入。
 * 项目源码用的是 bundler 风格（import './config' 不带 .ts），
 * 直接 node 运行需要补一个 resolve 钩子把无扩展名改写成 .ts。
 */
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';

register(pathToFileURL('./scripts/ts-resolve-hooks.mjs'));
