import type { UserPreferencesResource } from "../../client/resources/user-preferences"
import { getClient } from "./client"
const r = (): UserPreferencesResource => getClient().userPreferences
export const getUserPreference = (...args: Parameters<UserPreferencesResource["getUserPreference"]>) => r().getUserPreference(...args)
export const setUserPreference = (...args: Parameters<UserPreferencesResource["setUserPreference"]>) => r().setUserPreference(...args)
export const getPersistentDefault = (...args: Parameters<UserPreferencesResource["getPersistentDefault"]>) => r().getPersistentDefault(...args)
export const setPersistentDefault = (...args: Parameters<UserPreferencesResource["setPersistentDefault"]>) => r().setPersistentDefault(...args)
export const resetComputer = (...args: Parameters<UserPreferencesResource["resetComputer"]>) => r().resetComputer(...args)
export const getComputerUpgradeStatus = (...args: Parameters<UserPreferencesResource["getComputerUpgradeStatus"]>) => r().getComputerUpgradeStatus(...args)
export const upgradeComputer = (...args: Parameters<UserPreferencesResource["upgradeComputer"]>) => r().upgradeComputer(...args)
