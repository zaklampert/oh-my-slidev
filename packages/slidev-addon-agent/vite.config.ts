import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const addonRoot = fileURLToPath(new URL('.', import.meta.url))
const customNavControlsPath = resolve(addonRoot, 'src/PresenterAgentControls.vue')

export default {
  resolve: {
    alias: [
      {
        find: '#slidev/custom-nav-controls',
        replacement: customNavControlsPath,
      },
    ],
  },
}
