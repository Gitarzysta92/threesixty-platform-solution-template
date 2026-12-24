# Roles of the agents

Standing instructions of the Agent Fleet templates that work in this repository.
The fleet gives the file to the agent before its task.

| File | Template |
| --- | --- |
| `developer.md` | `developer` |
| `reviewer.md` | `reviewer` |
| `tester.md` | `tester` |

A file counts from the commit an agent starts on, so a change on `main` works for
the next agent without a new template version. **A file that is missing there stops
the agent before it starts**: do not rename or remove one while a template names it.
