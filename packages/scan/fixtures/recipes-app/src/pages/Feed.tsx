import { useEffect, useState } from 'react'
import { hive } from '../hive'
import type { Recipe } from '../types'

export const Feed = () => {
  const [recipes, setRecipes] = useState<Recipe[]>([])
  useEffect(() => {
    const stop = hive.data<Recipe>('recipes').orderBy('createdAt', 'desc').limit(50).live(setRecipes)
    return stop
  }, [])
  return <section>{recipes.map((recipe) => <article key={recipe.id}>{recipe.title}</article>)}</section>
}
