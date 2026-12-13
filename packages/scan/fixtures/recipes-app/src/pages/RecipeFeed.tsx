import { useEffect, useState } from 'react'
import { hive } from '../hive'
import type { Recipe } from '../types'

/** Recipes of one author, newest first. */
export const AuthorRecipes = ({ authorId }: { authorId: string }) => {
  const [recipes, setRecipes] = useState<Recipe[]>([])
  useEffect(() => {
    hive.data<Recipe>('recipes').where({ authorId }).orderBy('createdAt', 'desc').get().then(setRecipes)
  }, [authorId])
  return <ul>{recipes.map((recipe) => <li key={recipe.id}>{recipe.title}</li>)}</ul>
}
