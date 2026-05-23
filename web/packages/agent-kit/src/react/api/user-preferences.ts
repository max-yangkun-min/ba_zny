import type { UserPreferencesResource } from "../../client/resources/user-preferences"
import { getClient } from "./client"
const r = (): UserPreferencesResource => getClient().userPreferences
export const getUserPreference = (...args: Parameters<UserPreferencesResource["getUserPreference"]>) => r().getUserPreference(...args)
export const setUserPreference = (...args: Parameters<UserPreferencesResource["setUserPreference"]>) => r().setUserPreference(...args)
