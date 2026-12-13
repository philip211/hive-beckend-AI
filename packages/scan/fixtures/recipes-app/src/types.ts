export type Ingredient = { name: string; amount: string }

export interface Recipe {
  id: string
  title: string
  ingredients: Ingredient[]
  authorId: string
  createdAt: string
  cookMinutes: number
  rating: number
  photoUrl?: string
  difficulty: 'easy' | 'medium' | 'hard'
}

export interface Comment {
  id: string
  recipeId: string
  authorId: string
  text: string
  createdAt: string
}
