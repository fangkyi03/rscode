import {defineConfig} from '@playwright/test'
export default defineConfig({
 testDir:'.',testMatch:'**/*.spec.ts',timeout:15000,workers:1,
 use:{browserName:'chromium',channel:process.env.CHROME_CHANNEL||undefined,viewport:{width:370,height:780},colorScheme:'dark',trace:'retain-on-failure'},
})
