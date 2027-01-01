// The texts of our own screens, in the app's four languages, under a namespace of their own.

import i18next from '../i18n'
import en from './locales/en.json'
import ja from './locales/ja.json'
import zhCN from './locales/zh-CN.json'
import zhTW from './locales/zh-TW.json'

export const ACP_NAMESPACE = 'acp'

for (const [language, texts] of Object.entries({ en, 'zh-TW': zhTW, 'zh-CN': zhCN, ja })) {
  i18next.addResourceBundle(language, ACP_NAMESPACE, texts, true, true)
}
