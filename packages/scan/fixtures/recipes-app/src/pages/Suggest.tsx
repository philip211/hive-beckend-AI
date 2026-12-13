import { hive } from '../hive'

/** Server functions and one legacy endpoint the app still calls directly. */
export const suggest = (ingredients: string[]) => hive.call('recipes.suggest', { ingredients, limit: 5 })

export const searchLegacy = async (query: string) => {
  const response = await fetch(`/api/search?q=${encodeURIComponent(query)}`)
  return response.json()
}

export const report = (recipeId: string, reason: string) =>
  fetch('/api/reports', { method: 'POST', body: JSON.stringify({ recipeId, reason }) })
