import type { LicensesResource } from "../../client/resources/licenses"
import { getClient } from "./client"
const r = (): LicensesResource => getClient().licenses
export const getDeviceUuid = (...args: Parameters<LicensesResource["getDeviceUuid"]>) => r().getDeviceUuid(...args)
export const validateLicense = (...args: Parameters<LicensesResource["validateLicense"]>) => r().validateLicense(...args)
export const getLicenseStatus = (...args: Parameters<LicensesResource["getLicenseStatus"]>) => r().getLicenseStatus(...args)
export const uploadLicense = (...args: Parameters<LicensesResource["uploadLicense"]>) => r().uploadLicense(...args)
