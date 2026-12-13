import { useEffect, useState } from 'react'
import { hive } from '../hive'
import type { Comment } from '../types'

export const Comments = ({ recipeId, user }: { recipeId: string; user: { id: string } }) => {
  const [comments, setComments] = useState<Comment[]>([])
  const [text, setText] = useState('')
  useEffect(() => hive.data<Comment>('comments').where({ recipeId }).orderBy('createdAt').live(setComments), [recipeId])
  const send = () => hive.data('comments').insert({ recipeId, authorId: user.id, text, createdAt: new Date().toISOString() })
  return (
    <div>
      {comments.map((comment) => <p key={comment.id}>{comment.text}</p>)}
      <textarea value={text} onChange={(event) => setText(event.target.value)} />
      <button onClick={send}>Отправить</button>
    </div>
  )
}
