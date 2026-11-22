import axios from 'axios';

export interface LeetCodeApiProblem {
  frontendQuestionId: number;
  title: string;
  titleSlug: string;
  difficulty: 'Easy' | 'Medium' | 'Hard';
  isPaidOnly: boolean;
  topicTags: {
    name: string;
    slug: string;
  }[];
}

export const LEETCODE_GRAPHQL_URL = 'https://leetcode.com/graphql';

/**
 * Interface for fetching LeetCode problems page-by-page.
 * Decouples GraphQL HTTP transport from pagination/sync orchestration.
 */
export interface ILeetCodeFetcher {
  fetchPage(
    skip: number,
    limit: number
  ): Promise<{
    total: number;
    questions: LeetCodeApiProblem[];
  }>;
}

/**
 * Default production fetcher hitting LeetCode's public GraphQL endpoint
 * with exponential backoff retries and timeout protection.
 */
export class DefaultLeetCodeFetcher implements ILeetCodeFetcher {
  private timeoutMs: number;
  private maxRetries: number;

  constructor(timeoutMs: number = 10000, maxRetries: number = 2) {
    this.timeoutMs = timeoutMs;
    this.maxRetries = maxRetries;
  }

  async fetchPage(
    skip: number,
    limit: number
  ): Promise<{ total: number; questions: LeetCodeApiProblem[] }> {
    const query = `
      query problemsetQuestionList($categorySlug: String, $limit: Int, $skip: Int, $filters: QuestionListFilterInput) {
        problemsetQuestionList: questionList(
          categorySlug: $categorySlug
          limit: $limit
          skip: $skip
          filters: $filters
        ) {
          total: totalNum
          questions: data {
            frontendQuestionId: questionFrontendId
            title
            titleSlug
            difficulty
            isPaidOnly
            topicTags {
              name
              slug
            }
          }
        }
      }
    `;

    let lastError: Error | null = null;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        if (attempt > 0) {
          const backoff = 500 * Math.pow(2, attempt - 1);
          await new Promise((resolve) => setTimeout(resolve, backoff));
        }

        const response = await axios.post(
          LEETCODE_GRAPHQL_URL,
          {
            query,
            variables: {
              categorySlug: '',
              skip,
              limit,
              filters: {},
            },
          },
          {
            headers: {
              'Content-Type': 'application/json',
              'User-Agent':
                'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
            },
            timeout: this.timeoutMs,
          }
        );

        if (response.data?.errors && (!response.data?.data || !response.data?.data?.problemsetQuestionList)) {
          throw new Error(`GraphQL error: ${JSON.stringify(response.data.errors)}`);
        }

        const data = response.data?.data?.problemsetQuestionList;
        if (!data || !Array.isArray(data.questions)) {
          throw new Error('Malformed LeetCode GraphQL response: missing questionList.questions');
        }

        const questions: LeetCodeApiProblem[] = data.questions.map((q: any) => ({
          frontendQuestionId: parseInt(q.frontendQuestionId, 10),
          title: String(q.title || ''),
          titleSlug: String(q.titleSlug || '').toLowerCase().trim(),
          difficulty: q.difficulty || 'Medium',
          isPaidOnly: Boolean(q.isPaidOnly),
          topicTags: (q.topicTags || []).map((t: any) => ({
            name: String(t.name || ''),
            slug: String(t.slug || '').toLowerCase().trim(),
          })),
        }));

        return {
          total: Number(data.total) || 0,
          questions,
        };
      } catch (err: any) {
        lastError = err;
      }
    }

    throw lastError || new Error(`Failed to fetch LeetCode page (skip=${skip}, limit=${limit})`);
  }
}

export interface FetchLeetCodeOptions {
  limit?: number;
  pageSize?: number;
  startSkip?: number;
  delayMs?: number;
  fetcher?: ILeetCodeFetcher;
}

/**
 * Fetches problem list with tags from LeetCode's public GraphQL endpoint across multiple pages.
 * Bypasses LeetCode's 100-problem-per-request clamp via sequential batching.
 */
export async function fetchLeetCodeProblems(
  optionsOrLimit: number | FetchLeetCodeOptions = 250,
  fetcherOverride?: ILeetCodeFetcher
): Promise<LeetCodeApiProblem[]> {
  const options: FetchLeetCodeOptions =
    typeof optionsOrLimit === 'number'
      ? { limit: optionsOrLimit, fetcher: fetcherOverride }
      : { ...optionsOrLimit, fetcher: fetcherOverride || optionsOrLimit.fetcher };

  const targetLimit = options.limit !== undefined ? options.limit : 250;
  const pageSize = Math.min(100, Math.max(1, options.pageSize || 100));
  const fetcher = options.fetcher || new DefaultLeetCodeFetcher();
  const delayMs = options.delayMs || 0;

  const allProblems: LeetCodeApiProblem[] = [];
  let skip = options.startSkip || 0;

  while (allProblems.length < targetLimit) {
    const batchLimit = Math.min(pageSize, targetLimit - allProblems.length);
    try {
      const page = await fetcher.fetchPage(skip, batchLimit);
      if (!page || !Array.isArray(page.questions)) {
        throw new Error('Malformed provider response: missing or invalid questionList.questions');
      }
      if (page.questions.length === 0) {
        break;
      }

      allProblems.push(...page.questions);
      skip += page.questions.length;

      // If we received fewer questions than requested or reached total, we reached the end of the catalog
      if (page.questions.length < batchLimit || (page.total > 0 && skip >= page.total)) {
        break;
      }

      if (delayMs > 0 && allProblems.length < targetLimit) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    } catch (err: any) {
      console.warn(`[LeetCode API] Page fetch failed at skip=${skip}: ${err.message}`);
      // Re-throw so synchronization knows provider failed, rather than pretending catalog is empty or complete
      throw err;
    }
  }

  return allProblems;
}

/**
 * Curated high-yield core LeetCode problems (Blind 75 & Grind 75 canonical subset)
 * Used as reliable offline test fixture and baseline catalog.
 */
export function getCuratedCoreProblems(): LeetCodeApiProblem[] {
  return [
    {
      frontendQuestionId: 1,
      title: 'Two Sum',
      titleSlug: 'two-sum',
      difficulty: 'Easy',
      isPaidOnly: false,
      topicTags: [
        { name: 'Array', slug: 'array' },
        { name: 'Hash Table', slug: 'hash-table' },
      ],
    },
    {
      frontendQuestionId: 3,
      title: 'Longest Substring Without Repeating Characters',
      titleSlug: 'longest-substring-without-repeating-characters',
      difficulty: 'Medium',
      isPaidOnly: false,
      topicTags: [
        { name: 'Hash Table', slug: 'hash-table' },
        { name: 'String', slug: 'string' },
        { name: 'Sliding Window', slug: 'sliding-window' },
      ],
    },
    {
      frontendQuestionId: 15,
      title: '3Sum',
      titleSlug: '3sum',
      difficulty: 'Medium',
      isPaidOnly: false,
      topicTags: [
        { name: 'Array', slug: 'array' },
        { name: 'Two Pointers', slug: 'two-pointers' },
        { name: 'Sorting', slug: 'sorting' },
      ],
    },
    {
      frontendQuestionId: 20,
      title: 'Valid Parentheses',
      titleSlug: 'valid-parentheses',
      difficulty: 'Easy',
      isPaidOnly: false,
      topicTags: [
        { name: 'String', slug: 'string' },
        { name: 'Stack', slug: 'stack' },
      ],
    },
    {
      frontendQuestionId: 21,
      title: 'Merge Two Sorted Lists',
      titleSlug: 'merge-two-sorted-lists',
      difficulty: 'Easy',
      isPaidOnly: false,
      topicTags: [
        { name: 'Linked List', slug: 'linked-list' },
        { name: 'Recursion', slug: 'recursion' },
      ],
    },
    {
      frontendQuestionId: 23,
      title: 'Merge k Sorted Lists',
      titleSlug: 'merge-k-sorted-lists',
      difficulty: 'Hard',
      isPaidOnly: false,
      topicTags: [
        { name: 'Linked List', slug: 'linked-list' },
        { name: 'Heap (Priority Queue)', slug: 'heap-priority-queue' },
        { name: 'Divide and Conquer', slug: 'divide-and-conquer' },
      ],
    },
    {
      frontendQuestionId: 33,
      title: 'Search in Rotated Sorted Array',
      titleSlug: 'search-in-rotated-sorted-array',
      difficulty: 'Medium',
      isPaidOnly: false,
      topicTags: [
        { name: 'Array', slug: 'array' },
        { name: 'Binary Search', slug: 'binary-search' },
      ],
    },
    {
      frontendQuestionId: 53,
      title: 'Maximum Subarray',
      titleSlug: 'maximum-subarray',
      difficulty: 'Medium',
      isPaidOnly: false,
      topicTags: [
        { name: 'Array', slug: 'array' },
        { name: 'Divide and Conquer', slug: 'divide-and-conquer' },
        { name: 'Dynamic Programming', slug: 'dynamic-programming' },
      ],
    },
    {
      frontendQuestionId: 70,
      title: 'Climbing Stairs',
      titleSlug: 'climbing-stairs',
      difficulty: 'Easy',
      isPaidOnly: false,
      topicTags: [
        { name: 'Math', slug: 'math' },
        { name: 'Dynamic Programming', slug: 'dynamic-programming' },
        { name: 'Memoization', slug: 'memoization' },
      ],
    },
    {
      frontendQuestionId: 94,
      title: 'Binary Tree Inorder Traversal',
      titleSlug: 'binary-tree-inorder-traversal',
      difficulty: 'Easy',
      isPaidOnly: false,
      topicTags: [
        { name: 'Tree', slug: 'tree' },
        { name: 'Depth-First Search', slug: 'depth-first-search' },
        { name: 'Binary Tree', slug: 'binary-tree' },
      ],
    },
    {
      frontendQuestionId: 98,
      title: 'Validate Binary Search Tree',
      titleSlug: 'validate-binary-search-tree',
      difficulty: 'Medium',
      isPaidOnly: false,
      topicTags: [
        { name: 'Tree', slug: 'tree' },
        { name: 'Depth-First Search', slug: 'depth-first-search' },
        { name: 'Binary Search Tree', slug: 'binary-search-tree' },
        { name: 'Binary Tree', slug: 'binary-tree' },
      ],
    },
    {
      frontendQuestionId: 102,
      title: 'Binary Tree Level Order Traversal',
      titleSlug: 'binary-tree-level-order-traversal',
      difficulty: 'Medium',
      isPaidOnly: false,
      topicTags: [
        { name: 'Tree', slug: 'tree' },
        { name: 'Breadth-First Search', slug: 'breadth-first-search' },
        { name: 'Binary Tree', slug: 'binary-tree' },
      ],
    },
    {
      frontendQuestionId: 121,
      title: 'Best Time to Buy and Sell Stock',
      titleSlug: 'best-time-to-buy-and-sell-stock',
      difficulty: 'Easy',
      isPaidOnly: false,
      topicTags: [
        { name: 'Array', slug: 'array' },
        { name: 'Dynamic Programming', slug: 'dynamic-programming' },
      ],
    },
    {
      frontendQuestionId: 141,
      title: 'Linked List Cycle',
      titleSlug: 'linked-list-cycle',
      difficulty: 'Easy',
      isPaidOnly: false,
      topicTags: [
        { name: 'Hash Table', slug: 'hash-table' },
        { name: 'Linked List', slug: 'linked-list' },
        { name: 'Two Pointers', slug: 'two-pointers' },
      ],
    },
    {
      frontendQuestionId: 146,
      title: 'LRU Cache',
      titleSlug: 'lru-cache',
      difficulty: 'Medium',
      isPaidOnly: false,
      topicTags: [
        { name: 'Hash Table', slug: 'hash-table' },
        { name: 'Linked List', slug: 'linked-list' },
        { name: 'Design', slug: 'design' },
        { name: 'Doubly-Linked List', slug: 'doubly-linked-list' },
        { name: 'LRU Cache', slug: 'lru-cache' },
      ],
    },
    {
      frontendQuestionId: 200,
      title: 'Number of Islands',
      titleSlug: 'number-of-islands',
      difficulty: 'Medium',
      isPaidOnly: false,
      topicTags: [
        { name: 'Graph', slug: 'graph' },
        { name: 'Breadth-First Search', slug: 'breadth-first-search' },
        { name: 'Depth-First Search', slug: 'depth-first-search' },
        { name: 'Union Find', slug: 'union-find' },
      ],
    },
    {
      frontendQuestionId: 206,
      title: 'Reverse Linked List',
      titleSlug: 'reverse-linked-list',
      difficulty: 'Easy',
      isPaidOnly: false,
      topicTags: [
        { name: 'Linked List', slug: 'linked-list' },
        { name: 'Recursion', slug: 'recursion' },
      ],
    },
    {
      frontendQuestionId: 207,
      title: 'Course Schedule',
      titleSlug: 'course-schedule',
      difficulty: 'Medium',
      isPaidOnly: false,
      topicTags: [
        { name: 'Depth-First Search', slug: 'depth-first-search' },
        { name: 'Breadth-First Search', slug: 'breadth-first-search' },
        { name: 'Graph', slug: 'graph' },
        { name: 'Topological Sort', slug: 'topological-sort' },
      ],
    },
    {
      frontendQuestionId: 208,
      title: 'Implement Trie (Prefix Tree)',
      titleSlug: 'implement-trie-prefix-tree',
      difficulty: 'Medium',
      isPaidOnly: false,
      topicTags: [
        { name: 'Trie', slug: 'trie' },
        { name: 'Design', slug: 'design' },
        { name: 'Hash Table', slug: 'hash-table' },
      ],
    },
    {
      frontendQuestionId: 210,
      title: 'Course Schedule II',
      titleSlug: 'course-schedule-ii',
      difficulty: 'Medium',
      isPaidOnly: false,
      topicTags: [
        { name: 'Graph', slug: 'graph' },
        { name: 'Topological Sort', slug: 'topological-sort' },
        { name: 'Breadth-First Search', slug: 'breadth-first-search' },
      ],
    },
    {
      frontendQuestionId: 215,
      title: 'Kth Largest Element in an Array',
      titleSlug: 'kth-largest-element-in-an-array',
      difficulty: 'Medium',
      isPaidOnly: false,
      topicTags: [
        { name: 'Array', slug: 'array' },
        { name: 'Divide and Conquer', slug: 'divide-and-conquer' },
        { name: 'Sorting', slug: 'sorting' },
        { name: 'Heap (Priority Queue)', slug: 'heap-priority-queue' },
        { name: 'Quickselect', slug: 'quickselect' },
      ],
    },
    {
      frontendQuestionId: 295,
      title: 'Find Median from Data Stream',
      titleSlug: 'find-median-from-data-stream',
      difficulty: 'Hard',
      isPaidOnly: false,
      topicTags: [
        { name: 'Heap (Priority Queue)', slug: 'heap-priority-queue' },
        { name: 'Design', slug: 'design' },
        { name: 'Two Pointers', slug: 'two-pointers' },
      ],
    },
    {
      frontendQuestionId: 300,
      title: 'Longest Increasing Subsequence',
      titleSlug: 'longest-increasing-subsequence',
      difficulty: 'Medium',
      isPaidOnly: false,
      topicTags: [
        { name: 'Array', slug: 'array' },
        { name: 'Binary Search', slug: 'binary-search' },
        { name: 'Dynamic Programming', slug: 'dynamic-programming' },
      ],
    },
    {
      frontendQuestionId: 322,
      title: 'Coin Change',
      titleSlug: 'coin-change',
      difficulty: 'Medium',
      isPaidOnly: false,
      topicTags: [
        { name: 'Array', slug: 'array' },
        { name: 'Dynamic Programming', slug: 'dynamic-programming' },
        { name: 'Breadth-First Search', slug: 'breadth-first-search' },
      ],
    },
    {
      frontendQuestionId: 684,
      title: 'Redundant Connection',
      titleSlug: 'redundant-connection',
      difficulty: 'Medium',
      isPaidOnly: false,
      topicTags: [
        { name: 'Graph', slug: 'graph' },
        { name: 'Union Find', slug: 'union-find' },
        { name: 'Depth-First Search', slug: 'depth-first-search' },
      ],
    },
    {
      frontendQuestionId: 739,
      title: 'Daily Temperatures',
      titleSlug: 'daily-temperatures',
      difficulty: 'Medium',
      isPaidOnly: false,
      topicTags: [
        { name: 'Array', slug: 'array' },
        { name: 'Stack', slug: 'stack' },
        { name: 'Monotonic Stack', slug: 'monotonic-stack' },
      ],
    },
  ];
}

