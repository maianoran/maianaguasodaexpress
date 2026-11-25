# Rutas API publicadas por el Worker

- createCompanyWithAdmin
- createTenantUser
- recordCompanyPayment
- listCompanyPayments
- postCompanyAnnouncement
- recordOperationalSale
- cancelOperationalSale
- adjustCentralInventory
- createInventoryProduct
- recordProduction
- setBranchOpeningStock
- createBranchTransfer
- receiveBranchTransfer
- recordDispatchEvent
- setCompanyStatus
- updateCompanyBilling
- deleteTenantUser

Las operaciones de migración masiva no se exponen por HTTP en Workers Free. `suspendOverdueCompanies` se ejecuta mediante Cron Trigger diario.
