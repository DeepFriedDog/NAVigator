import "../config.js";
import { builderCode, dataSuffix } from "./builderCode.js";
const code = builderCode() ?? "bc_example1";
console.log(`builder code: ${builderCode() ? code : code + " (placeholder - set BUILDER_CODE in .env)"}`);
console.log(`ERC-8021 dataSuffix: ${dataSuffix(code)}`);
