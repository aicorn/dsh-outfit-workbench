/**
 * 存储层出口：`data/index.json` + `data/assets/<id>/` 的读写。
 * 存储层不做业务判断——校验都在 `src/domain`，这里只负责「校验过的对象落盘」。
 */
export {
  INDEX_VERSION,
  INDEX_FILE,
  ASSETS_DIR,
  emptyIndex,
  OutfitStore,
  openStore,
} from './store.js'

export { writeJsonAtomic, writeTextAtomic, writeBinaryAtomic, tempPathFor } from './atomic.js'
