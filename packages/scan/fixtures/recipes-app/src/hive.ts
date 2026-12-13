import { createHive } from '@hive/client'

export const hive = createHive({ url: 'https://hive.example.com', appId: 'recipes', publishableKey: 'pk_test_recipes_0123456789' })
