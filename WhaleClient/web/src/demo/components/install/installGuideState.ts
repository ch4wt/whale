import { create } from 'zustand'
import {
  detectDeviceEnv,
  getDefaultGuideTab,
  type InstallGuideTab,
} from '../../utils/deviceEnv.js'

type InstallGuideState = {
  open: boolean
  activeTab: InstallGuideTab
}

export const useInstallGuide = create<InstallGuideState>(() => ({
  open: false,
  activeTab: getDefaultGuideTab(detectDeviceEnv()),
}))

export const openInstallGuide = (tab?: InstallGuideTab): void => {
  const nextTab = tab ?? getDefaultGuideTab(detectDeviceEnv())
  useInstallGuide.setState({ open: true, activeTab: nextTab })
}

export const closeInstallGuide = (): void => {
  useInstallGuide.setState({ open: false })
}

export const setInstallGuideTab = (tab: InstallGuideTab): void => {
  useInstallGuide.setState({ activeTab: tab })
}
