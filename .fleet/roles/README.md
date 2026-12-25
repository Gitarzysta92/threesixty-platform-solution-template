# Roles of the agents

Standing instructions of the Agent Fleet templates that work in this repository.
The fleet gives the file to the agent before its task.

| File | Template |
| --- | --- |
| `lead.md` | `solution-lead` |
| `developer.md` | `solution-developer` |
| `reviewer.md` | `solution-reviewer` |
| `tester.md` | `solution-tester` |

The four are one team, the group `solution`. The fleet tells the lead who is in it, so
`lead.md` names no template: a role that is added to the group is used without a change
here. The templates `developer`, `reviewer` and `tester` from before read the same files.

A file counts from the commit an agent starts on, so a change on `main` works for
the next agent without a new template version. **A file that is missing there stops
the agent before it starts**: do not rename or remove one while a template names it.
