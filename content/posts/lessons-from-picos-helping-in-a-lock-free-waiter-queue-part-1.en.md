---
title: "Lessons from Picos: Helping in a lock-free Waiter Queue, Part 1"
description: "How Picos' lock-free waiter queue uses helping to let fibers complete each other's pending links, and what clients must do to use it correctly."
date: "2026-12-18"
lang: "en"
slug: "lessons-from-picos-helping-in-a-lock-free-waiter-queue-part-1"
translation: "picos-waiter-queue-part-1"
categories: ["OCaml","concurrency","lock-free programming"]
series: ["Picos"]
tags: ["picos","ocaml5","lock-free","helping","cas","data-structures","multicore"]
---

## Introduction

In the age of AI, on the verge of an existential crisis, I decided to make the best of a bad situation. So I set out to truly understand some ideas and techniques that have interested me for a long time. I am a simple programmer: AI certainly already knows more than I do, writes code faster than I do and likely better code than mine, and there won't be room for my "species" for long, probably. But if there is something it will never be able to take away from me, it is the satisfaction I feel after internalizing something I did not know before.

I am particularly interested in concurrency systems that use user-level fibers. I would like to understand how runtimes built with algebraic effects work to run fibers concurrently on a single core or in parallel on multiple cores, and how they handle scheduling, cancellation and structured concurrency.

OCaml 5 seems to have everything needed to accompany me on this journey. [Picos](https://github.com/ocaml-multicore/picos) is a good example to study: opinionated as it may be, it offers the tools to build runtimes of this kind.

In this article I will tackle the mechanisms underlying the [lock-free waiter queue](https://github.com/ocaml-multicore/picos/blob/main/lib/picos_std.sync/q.ml) that Picos uses to implement mutexes, condition variables and semaphores. In the next article I will instead focus on how this queue was typed, on the techniques we can take home and on some considerations regarding the [polymorphic variants](https://ocaml.org/manual/5.5/polyvariant.html) of OCaml.

> [!WARNING]
> The article requires reasonable familiarity with the OCaml language, with the semantics of atomic operations such as CAS (compare-and-swap) and exchange (atomic swap) and, more generally, with lock-free programming.

## The queue

For convenience I reproduce the entire source code of the queue in question, so as to be able to make a few initial remarks.

```ocaml
type ('a, _) tdt =
  | Nil : ('a, [> `Nil ]) tdt
  | Cons : { value : 'a; mutable next : 'a spine } -> ('a, [> `Cons ]) tdt

and 'a spine = S : ('a, [< `Nil | `Cons ]) tdt -> 'a spine [@@unboxed]

type 'a cons = ('a, [ `Cons ]) tdt

external as_cons : 'a spine -> 'a cons = "%identity"

type ('a, _) queue =
  | Zero : ('a, [> `Zero ]) queue
  | One : {
      head : 'a cons;
      tail : 'a cons;
      cons : 'a cons;
    }
      -> ('a, [> `One ]) queue

type ('a, 'n) one = ('a, ([< `One ] as 'n)) queue
type 'a t = T : ('a, [< `Zero | `One ]) queue -> 'a t [@@unboxed]

let[@inline] singleton value =
  let cons = Cons { value; next = S Nil } in
  T (One { head = cons; tail = cons; cons })

let[@inline] exec (One o : (_, _) one) =
  if o.tail != o.cons then
    let (Cons tl) = o.tail in
    if tl.next != S o.cons then tl.next <- S o.cons

let[@inline] snoc (One o as t : (_, _) one) value =
  exec t;
  let cons = Cons { value; next = S Nil } in
  T (One { head = o.head; tail = o.cons; cons })

let[@inline] add t value =
  match t with T Zero -> singleton value | T (One _ as o) -> snoc o value

let[@inline] head (One { head = Cons hd; _ } : (_, _) one) = hd.value

let[@inline] tail (One o as t : (_, _) one) =
  exec t;
  if o.head == o.cons then T Zero
  else
    let (Cons hd) = o.head in
    T (One { head = as_cons hd.next; tail = o.cons; cons = o.cons })

let rec iter (Cons cons_r : _ cons) action =
  action cons_r.value;
  match cons_r.next with S Nil -> () | S (Cons _ as cons) -> iter cons action

let[@inline] iter (One o as t : (_, _) one) action =
  exec t;
  iter o.head action

let rec find_tail (Cons cons_r as cons : _ cons) =
  match cons_r.next with S Nil -> cons | S (Cons _ as cons) -> find_tail cons

let[@tail_mod_cons] rec reject (Cons cons_r : _ cons) value =
  if cons_r.value != value then
    match cons_r.next with
    | S Nil -> raise_notrace Not_found
    | S (Cons _ as cons) ->
        S (Cons { value = cons_r.value; next = reject cons value })
  else cons_r.next

let remove (One o as t : (_, _) one) value =
  exec t;
  match reject o.head value with
  | S Nil -> T Zero
  | S (Cons _ as head) ->
      let tail = find_tail head in
      T (One { head; tail; cons = tail })
  | exception Not_found -> T t
```

A quick glance is enough to notice that the queue contains no atomic operations and does not use the synchronization primitives of the standard library, and this brings considerable performance benefits. It is therefore up to the synchronization primitives of Picos to use it correctly within their own atomic state.

Moreover, the structure of the queue is a bit more elaborate than that of a trivial sequential queue:

```ocaml
type 'a queue =
  | Nil
  | Cons of 'a * 'a queue
```

We in fact have as many as four main constructors, `Zero`, `One`, `Nil` and `Cons`, and some suspicious pointers: one to the head of the queue, one to the presumed end and a mysterious third pointer, called `cons`. Added to these is `next`, a mutable field that links each node to the following one.

## The problem

Let us imagine two concurrent fibers `A` and `B` running in parallel on different domains, which share a non-empty instance `q` of the queue through an atomic state. Both want to enqueue: `A` wants to insert `a`, while `B` wants to insert `b`.

To understand the non-trivial nature of the problem let us try a first approach: each fiber links the last existing node in `q` to the new element and then proposes the resulting queue via a CAS.

`A` wants to do:

```ocaml
tail(q).next <- a
CAS(atomic_state, q, q_a)
```

where `atomic_state` contains the shared queue and `q_a` denotes the new queue after the insertion of `a`.

`B`, for its part, wants to do:

```ocaml
tail(q).next <- b
CAS(atomic_state, q, q_b)
```

where `q_b` denotes the queue after the insertion of `b`.

You might be wondering: why modify the queue instead of taking advantage of the immutable data structures of OCaml? Why don't the two fibers just construct a new queue each and propose it with a CAS?

The answer is that this queue is used to build low-level primitives such as mutexes, condition variables and semaphores between fibers. Paying a constant cost to insert a new element is a very welcome property. The most frequent operations should not require copying many nodes, especially considering that a CAS might fail and that the work of the losing fiber would be wasted.

On the other hand, modifying shared state is anything but trivial, especially when one wants to go fast and cannot rely on the standard library's mutexes.

If we allowed a fiber to modify `tail(q).next` before attempting the CAS and the latter failed, the modification to the shared state would already have been performed and possibly propagated to other domains. If `A` executes `tail.next <- a`, then `B` executes `tail.next <- b` and finally `A` wins the CAS, the published queue might claim that `a` was added when instead the final link points to `b`.

Moreover, the write to `tail(q).next` would be exposed to a data race: the two fibers could modify the same field without there being a _happens-before_ relation between the two operations. The CAS protects the update of `atomic_state`, but it does not make the writes both fibers have already performed atomic, nor does it order them with respect to each other.

## The idea

Since `tail(q).next` cannot be safely updated before the CAS, all that remains is to do it afterwards:

```
if CAS(atomic_state, q, q_x) then
  tail(q).next <- x
```

Moving the write seems like a good solution, but the code snippet still raises a few questions:

1. What happens if the winning domain is suspended immediately after the CAS? The semantics of `q_x` is clear: it represents the queue `q` after the insertion of `x`. A "late" execution of `tail(q).next <- x`, however, leads to an inconsistent state for the other domains, until it is completed and propagated.
 
1. What should the definition of `q_x` therefore be? Until we execute `tail(q).next <- x`, there does not seem to be much difference between `q` and `q_x`, and the CAS itself almost looks like a `noop`.

1. The update of `tail(q).next`, a field that is shared between domains and mutable, remains unprotected by synchronization primitives. Data races could ask for nothing better.
 
### Helping

_Helping_ consists of allowing a thread to complete a step left pending by another.

In the queue by [Michael and Scott](https://www.cs.rochester.edu/u/scott/papers/1996_PODC_queues.pdf) that step is the advancement of the tail pointer, while in [SimQueue](https://www.cse.uoi.gr/wp-content/uploads/publications/TR2011-01.pdf#page=15) and [DoubleLink](https://concurrencyfreaks.blogspot.com/2017/01/doublelink-low-overhead-lock-free-queue.html) one completes the link of an already published node.

In Picos, `q_x` is a data structure capable of **describing** the link still to be made between the tail of `q` and the node containing `x`. When the winning CAS publishes `q_x`, `x` becomes **logically** the last element of the queue even though the physical link is still missing.

Any other fiber with access to `q_x` will therefore be able to link `x` before continuing with its own work, without having to wait for the fiber that published `q_x` to do it.

It remains to be seen how this mechanism is implemented.

## Zero, One, Nil, Cons

An instance of the queue can be created through two constructors:

- `Zero`: represents an empty queue;
- `One := { head; tail; cons }`: represents a queue with __at least__ one element.

The `queue` GADT reflects this distinction in the types as well thanks to the two indices `` `Zero `` and `` `One ``. The procedures that operate on the queue, such as `head`, `tail`, `remove` and `iter`, accept only `one`, i.e. the type-level proof that the queue is not empty. Moreover, `Zero` forces clients to handle the empty case.

The __logical__ non-empty queue goes from the value contained in the node pointed to by the `head` field to the one in the `cons` field, and is implemented as a linked list of nodes `Cons := { value; next }` ending in a `Nil`.

```mermaid
flowchart TB
  subgraph logical ["Logical queue"]
    direction LR
    LA["u"] --> LB["v"] --> LC["w"] --> LX["x"]
  end

  subgraph physical ["Physical queue (after a successful <code>snoc</code>)#160;#160;"]
    direction LR
    PX["x<br/>cons"] -- next --> PN(("Nil"))
    PA["u<br/>head"] -- next --> PB["v<br/>#160;"] -- next --> PC["w<br/>tail"] -- next --> PN
  end

  logical ~~~ physical
```

The fields `head`, `tail` and `cons` of `One` all have type `cons`, which with the index `` `Cons `` guarantees that they are never `Nil`. The internal procedures can therefore destructure them without checks. The `next` field of a `Cons` has type `spine`, which can contain either `Nil` or `Cons`. Whoever traverses the list must therefore handle its end.

The `tail` field is `cons` itself or the node that precedes it. In this second case the link `tail.next <- cons` might still be pending, according to the _helping_ logic we described above. The physical chain of a queue might therefore be "broken", and it might even continue after `cons` if we have a stale snapshot in hand.

> [!NOTE]
> A snapshot is a published version of the queue, read from the atomic state at a given instant.

The procedures that operate on the queue such as `add`, `remove`, `tail` and `iter` will therefore have as their first responsibility completing, when necessary, the link  `tail.next <- cons`. This is the purpose of `exec`.

Moreover, the procedures that traverse the queue such as `iter` and `remove` necessarily follow the physical chain, not the logical one, and on a stale snapshot they might go beyond `cons`. As we will see, for this reason too the client must do its part so that the queue works correctly.

## T, S

`T` is an _unboxed_ wrapper, hence with no runtime cost, around `queue`. It serves mainly to hide the index with an existential type, so that the empty queue and the non-empty one have the same type, `'a t`, and can be stored in the same atomic state.

`S` is a second _unboxed_ wrapper that hides the indices `` `Nil `` and `` `Cons `` with an existential type to generate a `spine`. In the next article we will see why the recursion of `tdt` goes through `spine` instead of being direct.

## exec

```ocaml
let[@inline] exec (One o : (_, _) one) =
  if o.tail != o.cons then
    let (Cons tl) = o.tail in
    if tl.next != S o.cons then tl.next <- S o.cons
```

Helping, in concrete terms, is all in `exec`. `One` records the logical link between `tail` and `cons`, and `exec` makes it physical.

```mermaid
flowchart TB
  subgraph physical ["Before <code>exec</code> (after a successful <code>snoc</code>)#160;#160;#160;#160;"]
    direction LR
    PX["x<br/>cons"] -- next --> PN(("Nil"))
    PA["u<br/>head"] -- next --> PB["v<br/>#160;"] -- next --> PC["w<br/>tail"] -- next --> PN
  end

  subgraph after ["After <code>exec</code>#160;#160;"]
    direction LR
    A2["u<br/>head"] -- next --> B2["v<br/>#160;"] -- next --> C2["w<br/>tail"] -- next --> X2["x<br/>cons"]
    X2 -- next --> N2(("Nil"))
  end

  physical ~~~ after
```

The operation performed by `exec` is not atomic, but it is __idempotent__, so a lack of synchronization between fibers running on different domains does not create problems: if several fibers complete the same link, they all write the same pointer into `tl.next`. [^1]

Let us suppose, moreover, that a domain stops an instant before writing into `tl.next` and resumes much later, when the node `tl` has even already left the queue. The link it is going to complete remains the one fixed when the queue in which `tl` was the `tail` was published. The write concerns the `next` field of that specific node, and its only possible successor is `o.cons`. So even if it arrives late it cannot do any harm, since other snapshots and the fields of all other nodes remain intact.

## snoc

```ocaml
let[@inline] snoc (One o as t : (_, _) one) value =
  exec t;
  let cons = Cons { value; next = S Nil } in
  T (One { head = o.head; tail = o.cons; cons })
```

Before doing anything else, `snoc` (i.e. `add` on a non-empty queue), `remove`, `tail` and `iter` call `exec`, because they need the physical link in the current snapshot to be complete. 

Note that `snoc` is the only one that builds a `One` with a pending physical link, i.e. with `tail` different from `cons`, being the only one that lengthens the physical chain. To do so it is in fact necessary to modify the `next` field of a shared node, and as we have seen this write cannot happen before the CAS.

`snoc` therefore merely records, or describes, this operation in constant time, leaving the task of executing it to a subsequent `exec`. The result is a new queue that can be proposed with a CAS. The queue reuses all the nodes of the snapshot on which it is built plus a new `cons` node with the value to be enqueued.

```mermaid
flowchart TB
  subgraph descriptors ["Descriptors"]
    direction LR
    Q["<b>q</b><br/>head = u<br/>tail = v or w<br/>cons = w"]
    QX["<b>q_x</b><br/>head = u<br/>tail = w<br/>cons = x"]
    Q -- "snoc q x" --> QX
  end

  subgraph nodes ["Shared nodes (if tail(q) = v, the exec in snoc links v → w first)"]
    direction LR
    A["u"] --> B["v"] --> C["w"]
    C -. pending .-> X["x"]
    X --> N(("Nil"))
  end

  descriptors ~~~ nodes
```

The other procedures instead create a `One` with `tail = cons`, without leaving pending links, because none of them has to update the `next` of a shared node:

- `singleton` starts from zero and has nothing to link to;
- `tail` removes nodes, it does not add any;
- `remove` links only freshly allocated nodes, so it can set their `next` at creation before anyone else can see them.


## The clients

Let us now see how a client should use this queue focusing on the case it was designed for, namely multiple fibers competing over the same queue while running in parallel on different domains.

In all three use cases (mutexes, condition variables and semaphores) Picos stores the queue `Q.t`, directly or wrapped in another type, inside an `Atomic.t`:

```ocaml
(* mutex.ml *)
type state =
  | Locked
  | Unlocked
  | Queued of { fiber : Fiber.Maybe.t; waiters : [ `Entry ] tdt Q.t }
type t = state Atomic.t

(* condition.ml *)
type t = Trigger.t Q.t Atomic.t

(* semaphore.ml, counter (int) or wait queue (Q.t) *)
type t = Obj.t Atomic.t
```

At any instant there is therefore only one published snapshot. Every concurrent update starts from this snapshot and proposes the result with a CAS[^2] or publishes it immediately with an `exchange`.

> [!IMPORTANT]
> It is essential that every procedure acts only on already published snapshots, even if stale.

All the operations that call `exec`, even those that do not lengthen the queue such as `tail` and `iter`, can complete a pending `tail.next <- cons` link. The queue `q_x` produced by a `snoc` is not published until the CAS succeeds, and it never will be if the CAS fails. Calling `exec` on an unpublished `q_x` would mean writing `tail.next <- x` while the published version might have decided `tail.next <- y`.

By respecting this rule, every fiber always finds itself with a consistent physical chain in hand. In a published snapshot only the last link can be pending. The others have already been completed, because every operation calls `exec` before proposing a new snapshot with a CAS. Operations on an `Atomic.t` are sequentially consistent, so everything a fiber writes before its own successful CAS, links and newly created nodes included, is visible to anyone who reads the value it published.


### head, tail, iter, remove

`head` is the exception that proves the rule because it only returns the first element of a non-empty queue, so it does not need the physical chain to be linked and does not call `exec`. There is, however, one more thing to keep in mind.

To take the first element, `head` and `tail` must be used together. The snapshot may be stale, and the risk is removing a head that another fiber has already taken. In that case the CAS that proposes the queue returned by `tail` will fail. For this reason the fiber must wait for the CAS to succeed before using the value returned by `head`. At least tail does not go beyond the `cons` of the snapshot it operates on, so any nodes added in the meantime are left untouched.

`iter` is particularly delicate because it executes an action `'a -> unit` on the value contained in each node. Nobody protects the queue from the chosen action, which therefore must neither modify it nor raise exceptions. Moreover, `iter` follows the physical chain up to `Nil`. On a stale snapshot it would end up executing the action even on nodes that are none of its business, i.e. those added later. For this reason Picos uses it only after an `exchange` that publishes an empty queue and hands the calling fiber a snapshot that nobody will be able to extend anymore.

`remove` traverses the queue to find the element to remove: it copies the nodes that precede it, links them to the rest of the queue and derives the new `cons` with `find_tail`. On a stale snapshot the damage is contained, because `remove` does not modify the shared nodes. If it removed a node that was none of its business, the result would be proposed with a CAS doomed to fail, and the client would retry on the updated state.

Moreover, `remove` is called only in the cleanup functions. These start when `Trigger.await` returns an exception, i.e. when the waiting fiber has been canceled and must remove itself from the queue. It is therefore assumed that the most frequent operations, whose constant cost is guaranteed by the implementation, are insertion at the tail (`add`) and normal removal from the head (`head` + `tail`).

## Putting it all together

Let's go back to the initial problem. Two fibers `A` and `B` running in parallel on different domains both want to enqueue a value into a queue `q` that already contains some elements.

> [!NOTE]
> In the diagrams below each node shows its value in bold, with the snapshots that use it as `tail` or `cons` written underneath.

```mermaid
flowchart TB
  subgraph s1 ["1. Published q, possibly with a pending link"]
    direction LR
    P1["..."] --> V1["<b>v</b><br/>tail(q)"]
    V1 -. pending .-> W1["<b>w</b><br/>cons(q)"]
  end
```

`A` enqueues `a` and `B` enqueues `b`. Each fiber builds a new queue with `snoc`, `q_a` and `q_b` respectively, and proposes it with a CAS. `snoc` will also safely complete the final link left pending in `q`, if necessary.

```mermaid
flowchart TB
  subgraph s2 ["2. A and B both run <code>snoc</code> on q#160;"]
    direction LR
    P2["..."] --> V2["<b>v</b><br/>tail(q)"] -- "exec (A and B)" --> W2["<b>w</b><br/>cons(q)<br/>tail(q_a)<br/>tail(q_b)"]
    W2 -. "pending in A" .-> A2["<b>a</b><br/>cons(q_a)"]
    W2 -. "pending in B" .-> B2["<b>b</b><br/>cons(q_b)"]
  end
```

Only one CAS wins: let's suppose it is the one by `B`.

```mermaid
flowchart TB
  subgraph s3 ["3. B wins the CAS, q_a is discarded"]
    direction LR
    P3["..."] --> V3["<b>v</b>"] --> W3["<b>w</b><br/>tail(q_b)"]
    W3 -. pending .-> B3["<b>b</b><br/>cons(q_b)"]
  end
```

The failed CAS of `A` will therefore force it to retry, this time enqueuing `a` at the end of `q_b` with another `snoc`, which will complete the link `tail(q_b).next <- b`.

```mermaid
flowchart TB
  subgraph s4 ["4. A retries on q_b and publishes q_ba"]
    direction LR
    P4["..."] --> V4["<b>v</b>"] --> W4["<b>w</b><br/>tail(q_b)"] -- "exec (A)" --> B4["<b>b</b><br/>tail(q_ba)"]
    B4 -. pending .-> A4["<b>a</b><br/>cons(q_ba)"]
  end
```

## Conclusion

In this article we have examined together what the main idea is behind the lock-free queue of Picos: _helping_. Thanks to this mechanism no fiber ever has to wait for another to complete its own work. If a CAS fails it is only because another one has succeeded, so someone always makes progress.

I would like to devote the next article to the types of the internal data structures, which are at once cause and effect of the way the various procedures are implemented. I would particularly like to explore the combination of GADTs and polymorphic variants. I believe I have understood it, and then we will see together whether I have understood it correctly. If I still have the strength I will also try to compare it with a typing based on ordinary variants, spending a few words on the tradeoffs.

[^1]: In reality idempotence alone is not enough: in C or C++ a data race is undefined behavior, even when all the writes involved write the same value. OCaml 5 instead offers stronger guarantees: its [memory model](https://ocaml.org/manual/5.5/memorymodel.html) limits the effects of a data race to just the location involved and never compromises type safety.

[^2]: The CAS compares values by physical identity. Every operation that produces a non-empty queue allocates a new `One` block, and the GC does not reuse it as long as someone references it. The only value that can reappear identical is `T Zero`, which, however, contains no data. The __ABA__ problem therefore does not arise.
